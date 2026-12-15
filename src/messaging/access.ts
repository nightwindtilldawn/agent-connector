// Agent access: the user's revocations (docs/stage-7-design.md §7.2). A
// session's or a whole integration's access can be revoked; the record is in
// the ledger, so it outlasts grants, engine restarts and relays binding again.
// It is checked when a relay binds and on every call, and only the user lifts
// it (restore). Revoking also ends the subject's live grants at once (the
// caller does that with Grants.revokeSession / revokeIntegration).
//
// Another process (an installer's command line) may write here through its own
// connection to the ledger: every check reads the table, nothing is cached.
import type { Db } from "../db.ts";
import type { AgentSessionPrincipal } from "./principal.ts";
import { sessionKey } from "./principal.ts";

export type AccessSubject = { kind: "session"; agent: string; sessionId: string } | { kind: "integration"; integration: string };

export interface Revocation {
  subject: AccessSubject;
  revokedAt: number;
  reason: string | null;
}

const ID = /^[\w-]{1,128}$/;

/** The subject's key in the table; null when it isn't a well-formed subject. */
export function subjectKey(s: AccessSubject): string | null {
  if (s.kind === "session") return ID.test(s.agent) && ID.test(s.sessionId) ? `session:${sessionKey(s)}` : null;
  if (s.kind === "integration") return ID.test(s.integration) ? `integration:${s.integration}` : null;
  return null;
}

function parseSubject(key: string): AccessSubject | null {
  const m = /^session:([\w-]+):([\w-]+)$/.exec(key);
  if (m) return { kind: "session", agent: m[1], sessionId: m[2] };
  const i = /^integration:([\w-]+)$/.exec(key);
  return i ? { kind: "integration", integration: i[1] } : null;
}

/**
 * Runs in a revocation's own transaction, just before the revocation is recorded: for example, to apply effects
 * already due before it. What the revocation itself ends is ended in storage (migration 18), however it is recorded.
 */
export type RevocationObserver = (subject: AccessSubject, at: number) => void;

export class AgentAccess {
  private readonly db: Db;
  private readonly observers: RevocationObserver[] = [];

  constructor(db: Db) {
    this.db = db;
  }

  /** Runs `observer` inside every revocation's transaction, before the revocation is recorded. */
  observeRevocations(observer: RevocationObserver) {
    this.observers.push(observer);
    return () => {
      const i = this.observers.indexOf(observer);
      if (i >= 0) this.observers.splice(i, 1);
    };
  }

  /** Records a revocation (again: keeps the first time), with its observers' effects. Returns false for a malformed subject. */
  revoke(subject: AccessSubject, reason: string | null = null, now = Date.now()): boolean {
    const key = subjectKey(subject);
    if (!key) return false;
    const run = () => {
      for (const observe of this.observers) observe(subject, now);
      this.db.prepare("INSERT OR IGNORE INTO agent_access_revocations (subject, revoked_at, reason) VALUES (?, ?, ?)").run(key, now, reason);
    };
    if (this.db.isTransaction) run();
    else {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        run();
        this.db.exec("COMMIT");
      } catch (error) {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return true;
  }

  /** Lifts a revocation; says whether there was one. */
  restore(subject: AccessSubject): boolean {
    const key = subjectKey(subject);
    if (!key) return false;
    return Number(this.db.prepare("DELETE FROM agent_access_revocations WHERE subject = ?").run(key).changes) > 0;
  }

  /** Whether this session may act: neither it nor its integration is revoked. `integration` is the relay's. */
  check(principal: AgentSessionPrincipal, integration: string): { ok: true } | { ok: false; reason: string } {
    const keys = [`session:${sessionKey(principal)}`, `integration:${integration}`, `integration:${principal.agent}`];
    const row = this.db.prepare(`SELECT subject FROM agent_access_revocations WHERE subject IN (?, ?, ?) LIMIT 1`).get(...keys) as
      | { subject: string }
      | undefined;
    if (!row) return { ok: true };
    return {
      ok: false,
      reason: row.subject.startsWith("session:")
        ? "The user revoked this session's access to Agent Connector."
        : "The user revoked this agent's access to Agent Connector.",
    };
  }

  list(): Revocation[] {
    const rows = this.db.prepare("SELECT subject, revoked_at, reason FROM agent_access_revocations ORDER BY revoked_at").all() as Array<{
      subject: string;
      revoked_at: number;
      reason: string | null;
    }>;
    return rows.flatMap((r) => {
      const subject = parseSubject(r.subject);
      return subject ? [{ subject, revokedAt: r.revoked_at, reason: r.reason }] : [];
    });
  }

  /** Monotonic across revocation and restore, including writes by another process. */
  epoch(subjects: readonly AccessSubject[]): number {
    const keys = subjects.map(subjectKey);
    if (!keys.length || keys.some((k) => k === null)) throw Error("Invalid access subjects.");
    const row = this.db
      .prepare(`SELECT coalesce(sum(generation),0) AS epoch FROM knowledge_access_epochs WHERE subject IN (${keys.map(() => "?").join(",")})`)
      .get(...keys);
    const epoch = Number(row?.epoch);
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw Error("Invalid access epoch.");
    return epoch;
  }
}
