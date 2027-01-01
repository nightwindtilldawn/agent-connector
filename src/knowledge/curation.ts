import { createHash } from "node:crypto";
import type { CandidatePage, EvidencePage, KnowledgeCandidate, KnowledgeHistory, KnowledgeRevision, KnowledgePage } from "../api-types.ts";
import type { Db } from "../db.ts";
import { evidenceTerms, MAX_EVIDENCE_TERMS } from "../evidence-terms.ts";
import { AuditLog } from "../messaging/audit.ts";
import { readTransaction, writeTransaction } from "../transaction.ts";
import { EnrollmentError, type KnowledgeEnrollment } from "./enrollment.ts";
import { projectEvidence } from "./pinned-source.ts";

const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const unavailable = () => new EnrollmentError("This project or revision is unavailable. Refresh the view.");
const sharedCollection = `SELECT c.id FROM knowledge_read_items i JOIN knowledge_read_collections c ON c.enrollment=i.enrollment`;
const columns = `r.id, r.item, predecessor, digest, body, grounds, observed_at AS observedAt,
  EXISTS(SELECT 1 FROM knowledge_session_records s WHERE s.enrollment=r.enrollment AND s.revision=r.id
    AND s.owner_action IS NOT NULL AND s.digest=r.digest AND s.hidden=0) AS sharedWithSessions,
  (${sharedCollection} WHERE i.enrollment=r.enrollment AND i.item=r.item) AS sharedCollection`;

export function approvedText(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /\p{Cc}/u.test(value.replace(/[\r\n\t]/g, "")))
    throw new EnrollmentError("Enter a nonempty excerpt within the displayed length limit.");
  // A best-effort warning for owner-selected text. Source selection and authorization enforce the boundary.
  if (
    /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk-|gh[pousr]_|github_pat_|AKIA)[A-Za-z0-9_-]{10,}|\bbearer\s+[A-Za-z0-9._~+/-]{12,}|\b(?:password|api[_ -]?key|secret)\s*[:=]\s*["']?[^\s"']{6,}|(?<![a-z])[a-z]:[\\/]|\\\\[^\s\\]+\\|(?:^|\s)\/[^\s/]+\/)/i.test(
      value,
    ) ||
    /(?=[A-Za-z0-9_+/=-]{32,})(?=[A-Za-z0-9_+/=-]*[a-z])(?=[A-Za-z0-9_+/=-]*[A-Z])(?=[A-Za-z0-9_+/=-]*[0-9])[A-Za-z0-9_+/=-]{32,}/.test(value)
  )
    throw new EnrollmentError("Remove sensitive values and absolute paths from this submission.");
  return value.trim();
}

/** Owner-only curation. Ordinary session tools use the separate, explicitly shared projection. */
export class OwnerCuration {
  private readonly db: Db;
  private readonly enrollment: KnowledgeEnrollment;
  private readonly audit: AuditLog;

  constructor(db: Db, enrollment: KnowledgeEnrollment) {
    this.db = db;
    this.enrollment = enrollment;
    this.audit = new AuditLog(db);
  }

  /** Combine the viewer's separate projections without changing the SQLite snapshot between reads. */
  snapshot<T>(read: () => T): T {
    return this.db.isTransaction ? read() : readTransaction(this.db, read);
  }

  hasEarlierShare(enrollment: string, item: string) {
    if (!uuid(enrollment) || !uuid(item) || !this.enrollment.permits(enrollment)) throw unavailable();
    return !!this.db
      .prepare(`SELECT 1 FROM knowledge_revisions r
      JOIN knowledge_session_records s ON s.revision=r.id AND s.enrollment=r.enrollment AND s.digest=r.digest
      WHERE r.enrollment=? AND r.item=? AND r.body IS NOT NULL AND s.hidden=0 AND s.owner_action IS NOT NULL
      AND EXISTS (SELECT 1 FROM knowledge_revisions n WHERE n.enrollment=r.enrollment AND n.predecessor=r.id)
      LIMIT 1`)
      .get(enrollment, item);
  }

  read(enrollment: string, item?: string | null, before?: string | null): KnowledgePage {
    return this.page(enrollment, item, before);
  }

  /** A page of one record's revisions, with whether sessions can still read any earlier one, on this page or not. */
  history(enrollment: string, item: string, before?: string | null): KnowledgeHistory {
    return this.snapshot(() => ({ ...this.page(enrollment, item, before), hasEarlierShare: this.hasEarlierShare(enrollment, item) }));
  }

  /** Resolve pinned versions to their owner items even after multiple private corrections. */
  itemsOf(enrollment: string, revisions: string[]) {
    if (!this.enrollment.permits(enrollment)) throw unavailable();
    const rows = this.db
      .prepare(`SELECT id, item FROM knowledge_revisions
      WHERE enrollment=? AND body IS NOT NULL AND id IN (SELECT value FROM json_each(?))`)
      .all(enrollment, JSON.stringify(revisions));
    return new Map(rows.map((r) => [String(r.id), String(r.item)]));
  }

  search(request: unknown): EvidencePage {
    if (!request || typeof request !== "object") throw unavailable();
    const { enrollment, query, before, match = "phrase" } = request as Record<string, unknown>;
    if (!uuid(enrollment) || (before != null && !uuid(before))) throw unavailable();
    if (typeof query !== "string" || !query.trim() || query.length > 200 || query.includes("\0"))
      throw new EnrollmentError("Enter 1 to 200 characters to search.");
    if (match !== "phrase" && match !== "all") throw new EnrollmentError("Choose a supported search mode.");
    const terms = evidenceTerms(query, match);
    if (terms.length > MAX_EVIDENCE_TERMS) throw new EnrollmentError(`Search for at most ${MAX_EVIDENCE_TERMS} distinct terms.`);
    const page = this.page(enrollment, null, before, terms);
    return {
      rows: page.rows.map((r) => projectEvidence({ source: r.item, revision: r.id, digest: r.digest, observedAt: r.observedAt, quote: r.body })),
      next: page.next,
    };
  }

  private page(enrollment: string, item?: string | null, before?: string | null, terms: readonly string[] = []): KnowledgePage {
    if (!uuid(enrollment) || (item != null && !uuid(item)) || (before != null && !uuid(before)) || !this.enrollment.permits(enrollment)) throw unavailable();
    const scope = item ? "r.item = ?" : "NOT EXISTS (SELECT 1 FROM knowledge_revisions s WHERE s.enrollment=r.enrollment AND s.predecessor=r.id)";
    const args = item ? [enrollment, item] : [enrollment];
    args.push(...terms);
    // Terms are already ASCII-folded. Skip a full lower() pass for literal Han, digits and punctuation.
    const filters = terms.map((term) => (/[a-z]/.test(term) ? "AND instr(lower(r.body), ?) > 0" : "AND instr(r.body, ?) > 0"));
    const visible = `WHERE r.enrollment=? AND r.body IS NOT NULL AND ${scope}
      AND EXISTS (SELECT 1 FROM knowledge_enrollments e WHERE e.id=r.enrollment AND e.withdrawn_at IS NULL)
      ${filters.join(" ")}`;
    return this.snapshot(() => {
      let position: number | null = null;
      if (before) {
        const anchor = this.db.prepare(`SELECT r.rowid AS position FROM knowledge_revisions r ${visible} AND r.id=?`).get(...args, before);
        if (!anchor) throw new EnrollmentError("This page changed. Return to the latest page.");
        position = Number(anchor.position);
      }
      // Browse backwards in display order and stop at 51. The enrollment
      // indexes order by item or predecessor, so using them here sorts the
      // entire project on each refresh. Keep indexed history and search.
      // Bound even the last page by the active enrollment's insertion range.
      // An enrollment cannot receive more rows after it is withdrawn.
      const browse = !item && !terms.length;
      const range = browse
        ? this.db.prepare("SELECT min(rowid) lo, max(rowid) hi FROM knowledge_revisions INDEXED BY knowledge_item_history WHERE enrollment=?").get(enrollment)
        : undefined;
      const order = browse ? "NOT INDEXED" : "";
      const rows = this.db
        .prepare(
          `SELECT ${columns} FROM knowledge_revisions r ${order} ${visible} ${range ? "AND r.rowid BETWEEN ? AND ?" : ""} ${before ? "AND r.rowid < ?" : ""} ORDER BY r.rowid DESC LIMIT 51`,
        )
        .all(...args, ...(range ? [range.lo, range.hi] : []), ...(before ? [position] : []))
        .map((row) => ({ ...row, sharedWithSessions: !!row.sharedWithSessions })) as unknown as KnowledgeRevision[];
      const more = rows.length > 50;
      if (more) rows.pop();
      return { rows, next: more ? rows[rows.length - 1].id : null };
    });
  }

  /** Agent observations for the enrolled project, newest first. Excerpts are resolved from the cited revision at read time. */
  candidates(enrollment: string, before?: string | null, item?: string): CandidatePage {
    if (!uuid(enrollment) || (before != null && !uuid(before))) throw unavailable();
    return this.snapshot(() => {
      // Eligibility is read in the same snapshot as the rows, so a withdrawal committed elsewhere cannot slip between them.
      if (!this.enrollment.permits(enrollment)) throw unavailable();
      let position: number | null = null;
      if (before) {
        const anchor = this.db.prepare("SELECT rowid AS position FROM knowledge_candidates WHERE enrollment=? AND id=?").get(enrollment, before);
        if (!anchor) throw new EnrollmentError("This page changed. Return to the latest page.");
        position = Number(anchor.position);
      }
      // As for records, the page follows insertion order. The proposed_at
      // index would sort and resolve citations beyond the current page.
      const range = item
        ? undefined
        : this.db
            .prepare("SELECT min(rowid) lo, max(rowid) hi FROM knowledge_candidates INDEXED BY knowledge_candidate_order WHERE enrollment=?")
            .get(enrollment);
      const found = this.db
        .prepare(
          `SELECT c.id,c.status,c.author_unit AS author,c.item,c.revision,c.digest,c.span_start AS start,c.span_end AS end,c.proposed_at AS proposedAt,
            r.body,r.digest AS citedDigest,
            EXISTS(SELECT 1 FROM knowledge_revisions n WHERE n.enrollment=c.enrollment AND n.predecessor=c.revision) AS superseded
          FROM knowledge_candidates c ${range ? "NOT INDEXED" : "INDEXED BY knowledge_candidate_order"} LEFT JOIN knowledge_revisions r ON r.id=c.revision AND r.enrollment=c.enrollment
          WHERE c.enrollment=? ${range ? "AND c.rowid BETWEEN ? AND ?" : ""} ${before ? "AND c.rowid < ?" : ""} ${item ? "AND c.item=?" : ""} ORDER BY c.rowid DESC LIMIT 51`,
        )
        .all(enrollment, ...(range ? [range.lo, range.hi] : []), ...(before ? [position] : []), ...(item ? [item] : []));
      const more = found.length > 50;
      if (more) found.pop();
      const rows = found.map((c): KnowledgeCandidate => {
        const [start, end] = [Number(c.start), Number(c.end)];
        const digest = typeof c.digest === "string" ? c.digest : null;
        const excerpt = digest && typeof c.body === "string" && c.citedDigest === digest ? Array.from(c.body).slice(start, end).join("") : null;
        return {
          id: String(c.id),
          kind: "observation",
          status: c.status === "dismissed" ? "dismissed" : "candidate",
          author: String(c.author),
          item: String(c.item),
          revision: String(c.revision),
          digest,
          start,
          end,
          proposedAt: Number(c.proposedAt),
          excerpt,
          current: excerpt !== null && !c.superseded,
        };
      });
      return { rows, next: more ? rows[rows.length - 1].id : null };
    });
  }

  /** The owner sets an observation aside. It stays listed as dismissed; no verification state changes. */
  dismissCandidate(request: unknown): void {
    if (!request || typeof request !== "object") throw unavailable();
    const { enrollment, id } = request as Record<string, unknown>;
    if (!uuid(enrollment) || !uuid(id)) throw unavailable();
    writeTransaction(this.db, () => {
      if (!this.enrollment.permits(enrollment)) throw unavailable();
      const found = this.db.prepare("SELECT status FROM knowledge_candidates WHERE id=? AND enrollment=?").get(id, enrollment);
      if (!found) throw unavailable();
      if (found.status !== "dismissed") {
        this.db.prepare("UPDATE knowledge_candidates SET status='dismissed' WHERE id=?").run(id);
        this.audit.record({ kind: "user" }, "knowledge-dismiss", id, "dismissed");
      }
    });
  }

  change(request: unknown): { sharedSourceChanged: boolean } {
    if (!request || typeof request !== "object") throw unavailable();
    const { action, enrollment, item, id, predecessor, body, grounds, intakeCollection, expectedCollection } = request as Record<string, unknown>;
    if (!uuid(enrollment) || !uuid(item) || !uuid(id)) throw unavailable();
    if (intakeCollection != null && (action !== "submit" || !uuid(intakeCollection))) throw unavailable();
    return writeTransaction(this.db, () => {
      if (!this.enrollment.permits(enrollment)) throw unavailable();
      let sharedSourceChanged = false;
      const current = this.db
        .prepare("SELECT id,body FROM knowledge_revisions WHERE enrollment=? AND item=? ORDER BY rowid DESC LIMIT 1")
        .get(enrollment, item);
      if (action === "delete") {
        if (!current || current.id !== predecessor) throw unavailable();
        if (current.body !== null) {
          this.db.prepare("UPDATE knowledge_revisions SET body=NULL, grounds=NULL, digest=NULL WHERE enrollment=? AND item=?").run(enrollment, item);
          // Observations keep their references but not the deleted text's digest.
          this.db.prepare("UPDATE knowledge_candidates SET digest=NULL WHERE enrollment=? AND item=?").run(enrollment, item);
          sharedSourceChanged = !!this.db.prepare("DELETE FROM knowledge_read_items WHERE enrollment=? AND item=?").run(enrollment, item).changes;
          this.audit.record({ kind: "user" }, "knowledge-delete", item, "deleted");
        }
      } else if (action === "submit" || action === "correct") {
        const content = approvedText(body, 4000);
        const reason = action === "correct" ? approvedText(grounds, 500) : null;
        if (action === "submit" ? id !== item || predecessor !== null : !uuid(predecessor) || item === id) throw unavailable();
        const digest = createHash("sha256").update(content).digest("hex");
        const old = this.db.prepare("SELECT enrollment,item,predecessor,digest,grounds,intake_collection FROM knowledge_revisions WHERE id=?").get(id);
        if (old) {
          if (
            old.enrollment !== enrollment ||
            old.item !== item ||
            old.predecessor !== predecessor ||
            old.digest !== digest ||
            old.grounds !== reason ||
            old.intake_collection !== (intakeCollection ?? null)
          )
            throw unavailable();
        } else {
          if (action === "submit" ? !!current : !current || current.id !== predecessor || current.body === null) throw unavailable();
          if (action === "correct") {
            const shared = this.db.prepare(`${sharedCollection} WHERE i.enrollment=? AND i.item=?`).get(enrollment, item)?.id ?? null;
            if ((expectedCollection ?? null) !== shared) throw new EnrollmentError("The record audience changed. Select the record again before saving.");
            sharedSourceChanged = shared !== null;
          }
          if (typeof intakeCollection === "string") {
            if (!this.db.prepare("SELECT 1 FROM knowledge_read_collections WHERE enrollment=? AND id=? AND include_new=1").get(enrollment, intakeCollection))
              throw unavailable();
            this.db.prepare("INSERT INTO knowledge_read_items(enrollment,item) VALUES(?,?)").run(enrollment, item);
          }
          this.db
            .prepare(
              "INSERT INTO knowledge_revisions (id,enrollment,item,predecessor,digest,body,grounds,observed_at,intake_collection) VALUES (?,?,?,?,?,?,?,?,?)",
            )
            .run(
              id,
              enrollment,
              item,
              predecessor as string | null,
              digest,
              content,
              reason,
              Date.now(),
              typeof intakeCollection === "string" ? intakeCollection : null,
            );
          this.audit.record({ kind: "user" }, action === "correct" ? "knowledge-correct" : "knowledge-submit", id, "recorded");
        }
      } else throw unavailable();
      return { sharedSourceChanged };
    });
  }
}
