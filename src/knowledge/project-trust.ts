import type { MemoryEvent, MemoryRule, MemoryTrust, MemoryUnit } from "../api-types.ts";
import type { Db } from "../db.ts";
import { validIntegrationId } from "../agents/types.ts";
import { EnrollmentError } from "./enrollment.ts";

type Policy = Pick<MemoryTrust, "mode" | "revision" | "configured">;
const requireCurrent: (ok: unknown) => asserts ok = (ok) => {
  if (!ok) throw new EnrollmentError("Project trust changed or is unavailable. Refresh access and try again.");
};
const columns = "agent, profile, can_read AS read, contribute";
function rule(row: Record<string, unknown>): MemoryRule {
  return { agent: String(row.agent), profile: String(row.profile), read: row.read === 1, contribute: row.contribute === 1 };
}

/**
 * Durable decisions, never live grants. SessionMemory verifies the live recipient
 * and directory, owns the surrounding transaction and publishes changes after
 * commit. Reads and exclusions remain possible during directory outages.
 */
export class ProjectTrust {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  private policy(enrollment: string): Policy {
    const row = this.db.prepare("SELECT mode, revision, configured FROM knowledge_trust WHERE enrollment=?").get(enrollment);
    requireCurrent(row && (row.mode === "manual" || row.mode === "project"));
    return { mode: row.mode, revision: Number(row.revision), configured: row.configured === 1 };
  }

  check(enrollment: string, unit: MemoryUnit): Policy & { excluded: boolean; rule?: MemoryRule } {
    const policy = this.policy(enrollment);
    const excluded = !!this.db
      .prepare("SELECT 1 FROM knowledge_trust_exclusions WHERE enrollment=? AND agent=? AND session_id=?")
      .get(enrollment, unit.agent, unit.sessionId);
    const result = { ...policy, excluded };
    if (!policy.configured || policy.mode !== "project" || excluded) return result;
    const row = this.db.prepare(`SELECT ${columns} FROM knowledge_trust_rules WHERE enrollment=? AND agent=?`).get(enrollment, unit.agent);
    return row ? { ...result, rule: rule(row) } : result;
  }

  view(enrollment: string): MemoryTrust {
    const policy = this.policy(enrollment);
    const rules = this.db.prepare(`SELECT ${columns} FROM knowledge_trust_rules WHERE enrollment=? ORDER BY agent`).all(enrollment).map(rule);
    const exclusions = this.db
      .prepare("SELECT agent, session_id AS sessionId FROM knowledge_trust_exclusions WHERE enrollment=? ORDER BY agent,session_id")
      .all(enrollment)
      .map((r) => ({ agent: String(r.agent), sessionId: String(r.sessionId) }));
    const history = this.db
      .prepare("SELECT at,action,agent,session_id,can_read,contribute FROM knowledge_trust_events WHERE enrollment=? ORDER BY id DESC LIMIT 50")
      .all(enrollment)
      .map(
        (r): MemoryEvent => ({
          at: Number(r.at),
          action: String(r.action),
          ...(r.agent === null ? {} : { agent: String(r.agent) }),
          ...(r.session_id === null ? {} : { sessionId: String(r.session_id) }),
          ...(r.can_read === null ? {} : { read: r.can_read === 1 }),
          ...(r.contribute === null ? {} : { contribute: r.contribute === 1 }),
        }),
      );
    return { ...policy, rules, exclusions, history };
  }

  save(enrollment: string, revision: number, mode: MemoryTrust["mode"], rules: readonly MemoryRule[]): void {
    requireCurrent(this.db.isTransaction && (mode === "project" || (mode === "manual" && rules.length === 0)));
    requireCurrent(new Set(rules.map((r) => r.agent)).size === rules.length);
    for (const r of rules) requireCurrent(validIntegrationId(r.agent) && r.profile.trim() && typeof r.read === "boolean" && typeof r.contribute === "boolean");
    const changed = this.db.prepare("UPDATE knowledge_trust SET mode=?, revision=revision+1, configured=1 WHERE enrollment=? AND revision=?");
    requireCurrent(changed.run(mode, enrollment, revision).changes);
    this.db.prepare("DELETE FROM knowledge_trust_rules WHERE enrollment=?").run(enrollment);
    this.record(enrollment, { action: mode });
    const insert = this.db.prepare("INSERT INTO knowledge_trust_rules(enrollment,agent,profile,can_read,contribute) VALUES(?,?,?,?,?)");
    for (const r of rules) {
      if (!r.read && !r.contribute) continue;
      insert.run(enrollment, r.agent, r.profile, Number(r.read), Number(r.contribute));
      this.record(enrollment, { action: "rule", agent: r.agent, read: r.read, contribute: r.contribute });
    }
  }

  exclude(enrollment: string, unit: MemoryUnit): void {
    requireCurrent(this.db.isTransaction);
    this.policy(enrollment);
    const insert = this.db.prepare("INSERT INTO knowledge_trust_exclusions(enrollment,agent,session_id) VALUES(?,?,?) ON CONFLICT DO NOTHING");
    const added = insert.run(enrollment, unit.agent, unit.sessionId).changes;
    // A renewed revocation supersedes any pending Restore even if the exclusion already exists.
    this.db.prepare("UPDATE knowledge_trust SET revision=revision+1 WHERE enrollment=?").run(enrollment);
    if (added) this.record(enrollment, { action: "exclude", agent: unit.agent, sessionId: unit.sessionId });
  }

  /** A stale Restore must not clear a later exclusion of the same unit. */
  restore(enrollment: string, revision: number, unit: MemoryUnit): void {
    requireCurrent(this.db.isTransaction && this.policy(enrollment).revision === revision);
    const remove = this.db.prepare("DELETE FROM knowledge_trust_exclusions WHERE enrollment=? AND agent=? AND session_id=?");
    requireCurrent(remove.run(enrollment, unit.agent, unit.sessionId).changes);
    this.db.prepare("UPDATE knowledge_trust SET revision=revision+1 WHERE enrollment=?").run(enrollment);
    this.record(enrollment, { action: "restore", agent: unit.agent, sessionId: unit.sessionId });
  }

  record(enrollment: string, event: Omit<MemoryEvent, "at">): void {
    requireCurrent(this.db.isTransaction);
    const { action, agent, sessionId, read, contribute } = event;
    this.db
      .prepare("INSERT INTO knowledge_trust_events(enrollment,at,action,agent,session_id,can_read,contribute) VALUES(?,?,?,?,?,?,?)")
      .run(
        enrollment,
        Date.now(),
        action,
        agent ?? null,
        sessionId ?? null,
        read == null ? null : Number(read),
        contribute == null ? null : Number(contribute),
      );
  }
}
