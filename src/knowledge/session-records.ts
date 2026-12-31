import { createHash, randomUUID } from "node:crypto";
import type { SessionRecord } from "../api-types.ts";
import type { Db } from "../db.ts";
import { evidenceTerms, MAX_EVIDENCE_TERMS } from "../evidence-terms.ts";
import { approvedText } from "./curation.ts";
import { type Checkpoint, repeatedFinding, usefulFinding } from "./contribution-checkpoints.ts";
import { EnrollmentError, type KnowledgeEnrollment } from "./enrollment.ts";

const uuid = (v: unknown) => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(v);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function check(ok: unknown): asserts ok {
  if (!ok) throw new EnrollmentError("Memory operation unavailable.");
}

function handle(revision: string, digest: string) {
  check(uuid(revision) && typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest));
}

// Only pinned owner bodies are projected. A private successor must have no observable
// effect on a pin. Neither correction reasons nor predecessor links leave curation.
const visible = `FROM knowledge_session_records s
  LEFT JOIN knowledge_revisions r ON s.owner_action IS NOT NULL AND r.enrollment=s.enrollment AND r.id=s.revision AND r.digest=s.digest
  WHERE s.hidden=0 AND s.enrollment=?
  AND EXISTS(SELECT 1 FROM knowledge_enrollments e WHERE e.id=s.enrollment AND e.withdrawn_at IS NULL)
  AND ((s.owner_action IS NULL AND s.body IS NOT NULL) OR r.body IS NOT NULL)`;
const fields = `s.revision AS source, s.revision, s.digest, coalesce(r.body,s.body) AS body, s.grounds,
  coalesce(s.author,'owner') AS author, coalesce(r.observed_at,s.observed_at) AS observedAt, 'unverified' AS verification,
  CASE WHEN s.owner_action IS NULL THEN 'contribution' ELSE 'owner' END AS kind`;

function record(value: unknown) {
  const row = value as SessionRecord;
  check(row && typeof row.body === "string" && row.digest === sha(row.body));
  return row;
}

/** Authenticated handlers own dispatch, access checks, transaction and audit. No grant is stored on a record. */
export class SessionRecords {
  private readonly db: Db;
  private readonly enrollment: KnowledgeEnrollment;

  constructor(db: Db, enrollment: KnowledgeEnrollment) {
    this.db = db;
    this.enrollment = enrollment;
  }

  private active(enrollment: string) {
    check(uuid(enrollment) && this.enrollment.permits(enrollment));
  }

  get(enrollment: string, revision: string, digest: string): SessionRecord {
    handle(revision, digest);
    this.active(enrollment);
    return record(this.db.prepare(`SELECT ${fields} ${visible} AND s.revision=? AND s.digest=?`).get(enrollment, revision, digest));
  }

  /** An owner may page through the full shared set, including contributions. */
  page(enrollment: string, before?: string | null) {
    return this.select(enrollment, before, [], 20);
  }

  search(enrollment: string, query?: string, before?: string | null) {
    check(query === undefined || (typeof query === "string" && query.isWellFormed() && query.length <= 200 && !query.includes("\0")));
    const terms = query === undefined ? [] : evidenceTerms(query, "all");
    check(query === undefined || (terms.length && terms.length <= MAX_EVIDENCE_TERMS));
    const { rows, next } = this.select(enrollment, before, terms, 10);
    return {
      rows: rows.map(({ body, grounds: _grounds, shareId: _share, ...identity }) => {
        const excerpt = Array.from(body).slice(0, 240).join("");
        return { ...identity, excerpt, truncated: excerpt !== body };
      }),
      next,
    };
  }

  private select(enrollment: string, before: string | null | undefined, terms: readonly string[], size: number) {
    this.active(enrollment);
    const filters = terms.map(() => "AND instr(lower(coalesce(r.body,s.body)), ?) > 0").join(" ");
    const scope = `${visible} ${filters}`;
    let position: number | null = null;
    if (before != null) {
      check(uuid(before));
      const anchor = this.db.prepare(`SELECT s.position ${scope} AND s.revision=?`).get(enrollment, ...terms, before);
      check(anchor);
      position = Number(anchor.position);
    }
    const rows = this.db
      .prepare(`SELECT ${fields},coalesce(s.owner_action,s.revision) AS shareId ${scope} AND (? IS NULL OR s.position < ?) ORDER BY s.position DESC LIMIT ?`)
      .all(enrollment, ...terms, position, position, size + 1)
      .map((row) => ({ ...record(row), shareId: String(row.shareId) }));
    const more = rows.length > size;
    if (more) rows.pop();
    return { rows, next: more ? rows[size - 1].revision : null };
  }

  /** The client supplies no identity, verification, source, revision or timestamp fields. */
  contribute(enrollment: string, author: string, requestId: string, body: string, grounds: string): { revision: string; digest: string };
  contribute(
    enrollment: string,
    author: string,
    requestId: string,
    body: string,
    grounds: string,
    checkpoint: Checkpoint | undefined,
  ): { revision: string; digest: string } | { skipped: true };
  contribute(enrollment: string, author: string, requestId: string, body: string, grounds: string, checkpoint?: Checkpoint) {
    this.active(enrollment);
    for (const [text, max] of [
      [author, 512],
      [requestId, 256],
      [body, 4000],
      [grounds, 500],
    ] as const) {
      check(typeof text === "string" && text.isWellFormed() && text.trim() && text.length <= max && !text.includes("\0"));
    }
    const content = approvedText(body, 4000);
    const basis = approvedText(grounds, 500);
    const request = sha(JSON.stringify([enrollment, author, requestId]));
    const existing = this.db.prepare("SELECT revision,body,grounds FROM knowledge_session_records WHERE request_hash=?").get(request);
    const digest = sha(content);
    if (existing) {
      // A dismissed finding has no text left. Retrying its submission cannot publish it again.
      check(existing.body === content && existing.grounds === basis);
      return { revision: String(existing.revision), digest };
    }
    if (checkpoint && !this.roomForFinding(enrollment, author, content, basis)) return { skipped: true as const };
    const revision = randomUUID();
    this.db
      .prepare(`INSERT INTO knowledge_session_records(enrollment,revision,request_hash,author,digest,body,grounds,observed_at)
      VALUES(?,?,?,?,?,?,?,?)`)
      .run(enrollment, revision, request, author, digest, content, basis, Date.now());
    return { revision, digest };
  }

  // Runs inside the same write transaction as the insert. Count visible agent records,
  // including explicit ones, toward automatic limits only. No second store of dismissed text.
  private roomForFinding(enrollment: string, author: string, body: string, grounds: string) {
    if (!usefulFinding(body, grounds)) return false;
    const hour = 60 * 60_000;
    const now = Date.now();
    const recent = this.db
      .prepare(`SELECT author, observed_at FROM knowledge_session_records
      WHERE enrollment=? AND hidden=0 AND author IS NOT NULL AND observed_at>? LIMIT 6`)
      .all(enrollment, now - 24 * hour);
    const own = recent.filter((r) => r.author === author);
    if (recent.length >= 6 || own.length >= 2 || own.some((r) => Number(r.observed_at) > now - hour)) return false;
    const shared = this.db.prepare(`SELECT coalesce(r.body,s.body) AS body ${visible} ORDER BY s.position DESC LIMIT 100`).all(enrollment);
    return !repeatedFinding(
      body,
      shared.map((r) => String(r.body)),
    );
  }

  /** Owner only. An approval covers exactly one reviewed version, never an item or a future correction. */
  share(enrollment: string, revision: string, digest: string, actionId: string) {
    handle(revision, digest);
    this.active(enrollment);
    check(uuid(actionId));
    const previous = this.db.prepare("SELECT enrollment,revision,digest FROM knowledge_session_records WHERE owner_action=?").get(actionId);
    if (previous) {
      check(previous.enrollment === enrollment && previous.revision === revision && previous.digest === digest);
      return;
    }
    const inserted = this.db
      .prepare(`INSERT INTO knowledge_session_records(enrollment,revision,digest,owner_action)
      SELECT r.enrollment,r.id,r.digest,? FROM knowledge_revisions r
      WHERE r.enrollment=? AND r.id=? AND r.digest=? AND r.body IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM knowledge_revisions n WHERE n.enrollment=r.enrollment AND n.predecessor=r.id)
        AND NOT EXISTS(SELECT 1 FROM knowledge_session_records s JOIN knowledge_revisions pinned
          ON pinned.enrollment=s.enrollment AND pinned.id=s.revision
          WHERE s.enrollment=r.enrollment AND s.owner_action IS NOT NULL AND s.hidden=0 AND pinned.item=r.item)`)
      .run(actionId, enrollment, revision, digest);
    check(inserted.changes === 1);
  }

  /** Owner only. A hidden owner excerpt stays private. A dismissed agent contribution loses its text. */
  hide(enrollment: string, revision: string, digest: string, shareId: string) {
    handle(revision, digest);
    this.active(enrollment);
    check(uuid(shareId));
    const changed = this.db
      .prepare(`UPDATE knowledge_session_records SET hidden=1,digest=NULL,body=NULL,grounds=NULL,author=NULL,observed_at=NULL
      WHERE enrollment=? AND revision=? AND digest=? AND hidden=0 AND coalesce(owner_action,revision)=?`)
      .run(enrollment, revision, digest, shareId);
    check(changed.changes === 1);
  }
}
