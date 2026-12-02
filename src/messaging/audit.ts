// The audit log (docs/stage-7-design.md §7.9): who did what to which subject,
// and the outcome. It never holds message text, by rule: only ids, states and
// reasons. Stage 8 reuses it.
import type { Db } from "../db.ts";
import type { Principal } from "./principal.ts";

export interface AuditEntry {
  id: number;
  at: number;
  actor: Principal;
  action: string;
  subject: string | null;
  outcome: string;
  reason: string | null;
}

export class AuditLog {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  record(actor: Principal, action: string, subject: string | null, outcome: string, reason: string | null = null, at = Date.now()): void {
    this.db
      .prepare("INSERT INTO audit_log (at, actor, action, subject, outcome, reason) VALUES (?, ?, ?, ?, ?, ?)")
      .run(at, JSON.stringify(actor), action, subject, outcome, reason);
  }

  recent(limit = 100): AuditEntry[] {
    return (this.db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(limit) as any[]).map((r) => ({
      id: Number(r.id),
      at: Number(r.at),
      actor: JSON.parse(r.actor),
      action: r.action,
      subject: r.subject ?? null,
      outcome: r.outcome,
      reason: r.reason ?? null,
    }));
  }
}
