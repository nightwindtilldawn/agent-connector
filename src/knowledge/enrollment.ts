import { statSync } from "node:fs";
import type { Db } from "../db.ts";
import { AuditLog } from "../messaging/audit.ts";
import { Projects } from "../messaging/projects.ts";

import type { EnrollmentView } from "../api-types.ts";

interface Enrollment {
  id: string;
  root: string;
  directory_identity: string;
}

export class EnrollmentError extends Error {}

const retained = `(EXISTS(SELECT 1 FROM knowledge_revisions r WHERE r.enrollment=knowledge_enrollments.id AND r.body IS NOT NULL)
  OR EXISTS(SELECT 1 FROM knowledge_session_records s WHERE s.enrollment=knowledge_enrollments.id AND s.hidden=0 AND s.author IS NOT NULL))`;

/** Workbench-only. The registry supplies candidate roots. A registration grants no knowledge access. */
export class KnowledgeEnrollment {
  private readonly db: Db;
  private readonly projects: Projects;
  private readonly audit: AuditLog;

  constructor(db: Db) {
    this.db = db;
    this.projects = new Projects(db);
    this.audit = new AuditLog(db);
  }

  private roots(): string[] {
    return this.projects
      .registered()
      .map((r) => r.root)
      .filter((root) => /^[a-z]:[\\/]/i.test(root));
  }

  private directoryIdentity(root: string): string | null {
    if (!this.roots().includes(root)) return null;
    const placed = this.projects.placeUncached(root);
    if (placed?.workspace !== root || placed.project?.id !== root) return null;
    try {
      const stat = statSync(root, { bigint: true });
      if (!stat.isDirectory() || !stat.ino || stat.birthtimeNs <= 0n) return null;
      return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
    } catch {
      return null;
    }
  }

  private active(): Enrollment | undefined {
    return this.db.prepare("SELECT id, root, directory_identity FROM knowledge_enrollments WHERE withdrawn_at IS NULL").get() as Enrollment | undefined;
  }

  permits(id: string): boolean {
    const active = this.active();
    return !!active && active.id === id && this.directoryIdentity(active.root) === active.directory_identity;
  }

  view(): EnrollmentView {
    const row = this.active();
    return {
      projects: this.roots(),
      withdrawn: this.db
        .prepare(`SELECT id, display_label AS label, withdrawn_at AS withdrawnAt FROM knowledge_enrollments WHERE withdrawn_at IS NOT NULL
        AND ${retained} ORDER BY withdrawn_at`)
        .all() as EnrollmentView["withdrawn"],
      active: row ? { id: row.id, root: row.root, available: this.directoryIdentity(row.root) === row.directory_identity } : null,
    };
  }

  /** The caller supplies an opaque action ID so a stale retry cannot enroll a withdrawn project again. */
  change(body: unknown): EnrollmentView {
    if (!body || typeof body !== "object") throw new EnrollmentError("Invalid enrollment request.");
    const { action, id, root } = body as Record<string, unknown>;
    if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
      throw new EnrollmentError("Invalid enrollment ID.");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const active = this.active();
      if (action === "enroll" && typeof root === "string") {
        const identity = this.directoryIdentity(root);
        if (!identity) throw new EnrollmentError("Select a current registered local project.");
        if (active?.id === id && active.root === root && active.directory_identity === identity) {
          // Idempotent retry of the same live enrollment.
        } else {
          if (active || this.db.prepare("SELECT 1 FROM knowledge_enrollments WHERE id = ?").get(id))
            throw new EnrollmentError("Enrollment changed. Refresh and try again.");
          this.db
            .prepare("INSERT INTO knowledge_enrollments (id, root, directory_identity, enrolled_at, display_label) VALUES (?, ?, ?, ?, ?)")
            .run(id, root, identity, Date.now(), root);
          this.audit.record({ kind: "user" }, "knowledge-enroll", id, "enrolled");
        }
      } else if (action === "erase") {
        if (!this.db.prepare("SELECT 1 FROM knowledge_enrollments WHERE id = ? AND withdrawn_at IS NOT NULL").get(id))
          throw new EnrollmentError("Select a withdrawn enrollment.");
        const erased = this.db.prepare("UPDATE knowledge_revisions SET body=NULL, grounds=NULL, digest=NULL WHERE enrollment=? AND body IS NOT NULL").run(id);
        const removed = this.db.prepare("DELETE FROM knowledge_session_records WHERE enrollment=?").run(id);
        this.db.prepare("UPDATE knowledge_candidates SET digest=NULL WHERE enrollment=?").run(id);
        this.db.prepare("UPDATE knowledge_enrollments SET display_label=NULL WHERE id=?").run(id);
        if (erased.changes || removed.changes) this.audit.record({ kind: "user" }, "knowledge-erase", id, "deleted");
      } else if (action === "withdraw") {
        // Withdrawal works even after a directory disappears. Only the exact enrollment can be withdrawn.
        const result = this.db
          .prepare(
            `UPDATE knowledge_enrollments SET root=NULL, directory_identity=NULL, display_label=CASE WHEN ${retained} THEN display_label END,
             withdrawn_at=? WHERE id=? AND withdrawn_at IS NULL`,
          )
          .run(Date.now(), id);
        if (result.changes) this.audit.record({ kind: "user" }, "knowledge-withdraw", id, "withdrawn");
        else if (!this.db.prepare("SELECT 1 FROM knowledge_enrollments WHERE id = ? AND withdrawn_at IS NOT NULL").get(id))
          throw new EnrollmentError("Enrollment changed. Refresh and try again.");
      } else {
        throw new EnrollmentError("Invalid enrollment action.");
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return this.view();
  }
}
