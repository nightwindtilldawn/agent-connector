// Exchanges and their participants (docs/stage-7-design.md §7.4, §7.9): a
// message that isn't a reply starts an exchange; replies join it. An exchange
// has a budget of agent sends (reserved by the exchange-budget limiter inside
// the dispatch transaction) and a participants set, which nothing assumes has
// two members. The user acts on an exchange explicitly: Stop, Extend.
import type { Db } from "../db.ts";

export type ExchangeState = "open" | "capped" | "stopped";

export interface Exchange {
  id: string;
  budget: number;
  used: number;
  state: ExchangeState;
  correlationId: string | null;
  createdAt: number;
  updatedAt: number;
}

const fromRow = (r: any): Exchange => ({
  id: r.id,
  budget: Number(r.budget),
  used: Number(r.used),
  state: r.state,
  correlationId: r.correlation_id ?? null,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

export class Exchanges {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  get(id: string): Exchange | undefined {
    const r = this.db.prepare("SELECT * FROM agent_exchanges WHERE id = ?").get(id);
    return r ? fromRow(r) : undefined;
  }

  /** Creates the exchange if it doesn't exist yet (inside the dispatch transaction). */
  ensure(id: string, budget: number, now: number): Exchange {
    this.db
      .prepare("INSERT OR IGNORE INTO agent_exchanges (id, budget, used, state, created_at, updated_at) VALUES (?, ?, 0, 'open', ?, ?)")
      .run(id, budget, now, now);
    return this.get(id)!;
  }

  /** Takes one send from the budget: succeeds only if a row changed. The last one caps the exchange. */
  reserve(id: string, now: number): boolean {
    const r = this.db
      .prepare(
        `UPDATE agent_exchanges SET used = used + 1, state = CASE WHEN used + 1 >= budget THEN 'capped' ELSE state END, updated_at = ?
         WHERE id = ? AND state = 'open' AND used < budget`,
      )
      .run(now, id);
    return Number(r.changes) === 1;
  }

  addParticipants(id: string, sessions: Array<{ agent: string; sessionId: string }>): void {
    const insert = this.db.prepare("INSERT OR IGNORE INTO agent_exchange_participants (exchange_id, agent, session_id) VALUES (?, ?, ?)");
    for (const s of sessions) insert.run(id, s.agent, s.sessionId);
  }

  isParticipant(id: string, s: { agent: string; sessionId: string }): boolean {
    return !!this.db.prepare("SELECT 1 FROM agent_exchange_participants WHERE exchange_id = ? AND agent = ? AND session_id = ?").get(id, s.agent, s.sessionId);
  }

  participants(id: string): Array<{ agent: string; sessionId: string }> {
    return (this.db.prepare("SELECT agent, session_id FROM agent_exchange_participants WHERE exchange_id = ? ORDER BY agent, session_id").all(id) as any[]).map(
      (r) => ({ agent: r.agent, sessionId: r.session_id }),
    );
  }

  /** The user's Stop: no further sends in this exchange. */
  stop(id: string, now = Date.now()): boolean {
    return (
      Number(this.db.prepare("UPDATE agent_exchanges SET state = 'stopped', updated_at = ? WHERE id = ? AND state != 'stopped'").run(now, id).changes) === 1
    );
  }

  /** The user's Extend: `more` sends on top of the budget; a capped exchange opens again. A stopped one stays stopped. */
  extend(id: string, more: number, now = Date.now()): boolean {
    if (!Number.isInteger(more) || more < 1) return false;
    const r = this.db
      .prepare(
        `UPDATE agent_exchanges SET budget = budget + ?, state = CASE WHEN state = 'capped' THEN 'open' ELSE state END, updated_at = ?
         WHERE id = ? AND state != 'stopped'`,
      )
      .run(more, now, id);
    return Number(r.changes) === 1;
  }
}
