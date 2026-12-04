import { createHash } from "node:crypto";
import type { KnowledgeRevision } from "../api-types.ts";
import type { Db } from "../db.ts";
import { AuditLog } from "../messaging/audit.ts";
import { EnrollmentError, KnowledgeEnrollment } from "./enrollment.ts";

const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const unavailable = () => new EnrollmentError("This project or revision is unavailable. Refresh the view.");
const columns = "id, item, predecessor, digest, body, grounds, observed_at AS observedAt";

function approvedText(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /\p{Cc}/u.test(value.replace(/[\r\n\t]/g, "")))
    throw new EnrollmentError("Enter a nonempty excerpt within the displayed length limit.");
  // Owner-selected excerpts only. Reject common secrets and absolute paths without echoing matches.
  if (
    /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk-|gh[pousr]_|github_pat_|AKIA)[A-Za-z0-9_-]{10,}|(?:bearer|password|api[_ -]?key|secret)\s*[:= ]\s*\S{6,}|[a-z]:[\\/]|\\\\[^\s\\]+\\|(?:^|\s)\/[^\s/]+\/)/i.test(
      value,
    ) ||
    /(?=[A-Za-z0-9_+/=-]{32,})(?=[A-Za-z0-9_+/=-]*[a-z])(?=[A-Za-z0-9_+/=-]*[A-Z])(?=[A-Za-z0-9_+/=-]*[0-9])[A-Za-z0-9_+/=-]{32,}/.test(value)
  )
    throw new EnrollmentError("Remove sensitive values and absolute paths from this submission.");
  return value.trim();
}

/** All entry points are under authenticated workbench routes. No integration registers knowledge tools. */
export class OwnerCuration {
  private readonly db: Db;
  private readonly enrollment: KnowledgeEnrollment;
  private readonly audit: AuditLog;

  constructor(db: Db, enrollment: KnowledgeEnrollment) {
    this.db = db;
    this.enrollment = enrollment;
    this.audit = new AuditLog(db);
  }

  read(enrollment: string, item?: string | null, before?: string | null): KnowledgeRevision[] {
    if (!uuid(enrollment) || (before && !uuid(before)) || !this.enrollment.permits(enrollment)) throw unavailable();
    if (item) {
      if (!uuid(item)) throw unavailable();
      return this.db
        .prepare(
          `SELECT ${columns} FROM knowledge_revisions r WHERE enrollment=? AND item=? AND body IS NOT NULL AND (? IS NULL OR r.rowid < (SELECT rowid FROM knowledge_revisions WHERE enrollment=r.enrollment AND item=r.item AND id=? AND body IS NOT NULL)) AND EXISTS (SELECT 1 FROM knowledge_enrollments e WHERE e.id=r.enrollment AND e.withdrawn_at IS NULL) ORDER BY rowid DESC LIMIT 50`,
        )
        .all(enrollment, item, before ?? null, before ?? null) as unknown as KnowledgeRevision[];
    }
    return this.db
      .prepare(`SELECT ${columns} FROM knowledge_revisions r WHERE enrollment=? AND body IS NOT NULL AND (? IS NULL OR r.rowid < (SELECT rowid FROM knowledge_revisions WHERE enrollment=r.enrollment AND id=? AND body IS NOT NULL))
      AND EXISTS (SELECT 1 FROM knowledge_enrollments e WHERE e.id=r.enrollment AND e.withdrawn_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM knowledge_revisions s WHERE s.predecessor=r.id AND s.enrollment=r.enrollment)
      ORDER BY rowid DESC LIMIT 50`)
      .all(enrollment, before ?? null, before ?? null) as unknown as KnowledgeRevision[];
  }

  change(request: unknown): void {
    if (!request || typeof request !== "object") throw unavailable();
    const { action, enrollment, item, id, predecessor, body, grounds } = request as Record<string, unknown>;
    if (!uuid(enrollment) || !uuid(item) || !uuid(id)) throw unavailable();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.enrollment.permits(enrollment)) throw unavailable();
      const current = this.db
        .prepare("SELECT id,body FROM knowledge_revisions WHERE enrollment=? AND item=? ORDER BY rowid DESC LIMIT 1")
        .get(enrollment, item);
      if (action === "delete") {
        if (!current || current.id !== predecessor) throw unavailable();
        if (current.body !== null) {
          this.db.prepare("UPDATE knowledge_revisions SET body=NULL, grounds=NULL, digest=NULL WHERE enrollment=? AND item=?").run(enrollment, item);
          this.audit.record({ kind: "user" }, "knowledge-delete", item, "deleted");
        }
      } else if (action === "submit" || action === "correct") {
        const content = approvedText(body, 4000);
        const reason = action === "correct" ? approvedText(grounds, 500) : null;
        if (action === "submit" ? id !== item || predecessor !== null : !uuid(predecessor) || item === id) throw unavailable();
        const digest = createHash("sha256").update(content).digest("hex");
        const old = this.db.prepare("SELECT enrollment,item,predecessor,digest,grounds FROM knowledge_revisions WHERE id=?").get(id);
        if (old) {
          if (old.enrollment !== enrollment || old.item !== item || old.predecessor !== predecessor || old.digest !== digest || old.grounds !== reason)
            throw unavailable();
        } else {
          if (action === "submit" ? !!current : !current || current.id !== predecessor || current.body === null) throw unavailable();
          this.db
            .prepare("INSERT INTO knowledge_revisions (id,enrollment,item,predecessor,digest,body,grounds,observed_at) VALUES (?,?,?,?,?,?,?,?)")
            .run(id, enrollment, item, predecessor as string | null, digest, content, reason, Date.now());
          this.audit.record({ kind: "user" }, action === "correct" ? "knowledge-correct" : "knowledge-submit", id, "recorded");
        }
      } else throw unavailable();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}
