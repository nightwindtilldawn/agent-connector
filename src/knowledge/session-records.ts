import { createHash, randomUUID } from "node:crypto";
import type { SessionRecord, SharedReference } from "../api-types.ts";
import type { Db } from "../db.ts";
import { evidenceTerms, MAX_EVIDENCE_TERMS } from "../evidence-terms.ts";
import { approvedText } from "./curation.ts";
import { EnrollmentError, type KnowledgeEnrollment } from "./enrollment.ts";

import { packPreview, preview } from "./memory-preview.ts";

type Relations = { dependsOn?: SharedReference[]; supersedes?: SharedReference; disputes?: SharedReference };
export const MAX_DEPENDENCIES = 8;
const DISPUTE_PREVIEW = 4;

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
  WHERE s.hidden=0 AND s.enrollment=:enrollment
  AND EXISTS(SELECT 1 FROM knowledge_enrollments e WHERE e.id=s.enrollment AND e.withdrawn_at IS NULL)
  AND ((s.owner_action IS NULL AND s.body IS NOT NULL) OR r.body IS NOT NULL)`;
const fields = `s.revision AS source, s.revision, s.digest, coalesce(r.body,s.body) AS body, s.grounds,
  coalesce(s.author,'owner') AS author, coalesce(r.observed_at,s.observed_at) AS observedAt, 'unverified' AS verification,
  CASE WHEN s.owner_action IS NULL THEN 'contribution' ELSE 'owner' END AS kind`;

// The publication, not just the revision, matters when an owner hides and later re-shares a pin.
// Withdrawal and replacement propagate only over evidence edges. UNION visits a diamond once.
// The extra seed lets a correction validate its evidence against the state it would create.
const lifecycle = `WITH RECURSIVE retired(position) AS (
    SELECT position FROM knowledge_session_records WHERE enrollment=:enrollment AND hidden=1
    UNION SELECT parent FROM knowledge_session_links WHERE enrollment=:enrollment AND kind='supersedes'
    UNION SELECT :retiring
    UNION SELECT l.child FROM knowledge_session_links l JOIN retired t ON t.position=l.parent WHERE l.kind='depends'
  ), conflicts(a,b) AS (
    SELECT child,parent FROM knowledge_session_links WHERE enrollment=:enrollment AND kind='disputes'
      AND parent NOT IN retired AND child NOT IN retired
  )`;
const scope = (enrollment: string, retiring = -1) => ({ enrollment, retiring });
const active = "AND s.position NOT IN retired";
const disputed = "s.position IN (SELECT a FROM conflicts UNION SELECT b FROM conflicts)";

// Group before paging, preserving the evidence set, author, grounds, and distinct disputed targets.
// Choose the newest publication before filtering its lifecycle, so an old copy cannot replace a correction.
const uniquePreviews = `, representatives AS (
  SELECT max(s.position) FROM knowledge_session_records s WHERE s.enrollment=:enrollment AND s.hidden=0
  GROUP BY CASE WHEN s.owner_action IS NOT NULL OR ${disputed} THEN s.position END,
    s.author,s.digest,s.grounds,
    (SELECT group_concat(kind || ':' || parent ORDER BY parent) FROM knowledge_session_links WHERE child=s.position)
)`;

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
    const found = this.db
      .prepare(`${lifecycle} SELECT ${fields}, s.position ${visible} ${active} AND s.revision=? AND s.digest=?`)
      .get(scope(enrollment), revision, digest);
    check(found);
    const { position, ...data } = found;
    const row = record(data);
    const links = this.db
      .prepare(`${lifecycle}
      SELECT s.revision,s.digest, l.kind FROM knowledge_session_records s JOIN (
        SELECT parent AS peer,kind FROM knowledge_session_links WHERE child=? AND kind='depends'
        UNION ALL SELECT b,'disputes' FROM conflicts WHERE a=?
        UNION ALL SELECT a,'disputes' FROM conflicts WHERE b=?
      ) l ON l.peer=s.position WHERE s.hidden=0 AND s.enrollment=:enrollment
      ORDER BY l.kind, s.position DESC LIMIT ${MAX_DEPENDENCIES + DISPUTE_PREVIEW + 1}`)
      .all(scope(enrollment), position, position, position);
    for (const link of links) {
      const ref = { revision: String(link.revision), digest: String(link.digest) };
      if (link.kind === "depends") {
        row.dependsOn ??= [];
        row.dependsOn.push(ref);
      } else {
        row.disputed = true;
        row.disputes ??= [];
        if (row.disputes.length < DISPUTE_PREVIEW) row.disputes.push(ref);
        else row.moreDisputes = true;
      }
    }
    return row;
  }

  /** An owner may page through the full shared set, including contributions. */
  page(enrollment: string, before?: string | null) {
    return this.select(enrollment, before, [], "owner");
  }

  search(enrollment: string, query?: string, before?: string | null, compact = false) {
    check(query === undefined || (typeof query === "string" && query.isWellFormed() && query.length <= 200 && !query.includes("\0")));
    const terms = query === undefined ? [] : evidenceTerms(query, "all");
    check(query === undefined || (terms.length && terms.length <= MAX_EVIDENCE_TERMS));
    const { rows, next } = this.select(enrollment, before, terms, compact ? "compact" : "search");
    const results = rows.map(({ body, grounds: _grounds, shareId: _share, ...identity }) => {
      if (compact) return { ...identity, ...preview(body, terms) };
      const excerpt = Array.from(body).slice(0, 240).join("");
      return { ...identity, excerpt, truncated: excerpt !== body };
    });
    return compact ? packPreview(results, next) : { rows: results, next };
  }

  private select(enrollment: string, before: string | null | undefined, terms: readonly string[], mode: "owner" | "compact" | "search") {
    this.active(enrollment);
    const size = mode === "owner" ? 20 : 10;
    const filters = terms.map(() => "AND instr(lower(coalesce(r.body,s.body)), ?) > 0").join(" ");
    const cte = lifecycle + (mode === "compact" ? uniquePreviews : "");
    const where = [visible, filters, mode === "owner" ? "" : active, mode === "compact" ? "AND s.position IN representatives" : ""].join(" ");
    let position: number | null = null;
    if (before != null) {
      check(uuid(before));
      const anchor = this.db.prepare(`${cte} SELECT s.position ${where} AND s.revision=?`).get(scope(enrollment), ...terms, before);
      check(anchor);
      position = Number(anchor.position);
    }
    const rows = this.db
      .prepare(`${cte} SELECT ${fields},coalesce(s.owner_action,s.revision) AS shareId, ${disputed} AS conflict,
        s.position IN retired AS stale, EXISTS(SELECT 1 FROM knowledge_session_links WHERE parent=s.position AND kind='supersedes') AS replaced
        ${where} AND (? IS NULL OR s.position < ?) ORDER BY s.position DESC LIMIT ?`)
      .all(scope(enrollment), ...terms, position, position, size + 1)
      .map(({ shareId, conflict, stale, replaced, ...data }) => {
        const row = record(data);
        if (conflict) row.disputed = true;
        if (stale) row.lifecycle = replaced ? "superseded" : "stale";
        return { ...row, shareId: String(shareId) };
      });
    const more = rows.length > size;
    if (more) rows.pop();
    return { rows, next: more ? rows[size - 1].revision : null };
  }

  /** Authenticate references against this publication set, including the effect of this very correction. */
  private resolveLinks(enrollment: string, author: string, relations: Relations, retry?: number) {
    const links = new Map<number, string>();
    let retiring = -1;
    const resolve = (ref: SharedReference, kind: string) => {
      handle(ref.revision, ref.digest);
      const target = this.db
        .prepare(`${lifecycle} SELECT s.position, s.author, coalesce(r.body,s.body) AS body,
          (SELECT child FROM knowledge_session_links WHERE parent=s.position AND kind='supersedes') AS replacement
        ${visible} ${kind === "supersedes" && retry ? "" : active} AND s.revision=? AND s.digest=?`)
        .get(scope(enrollment, retiring), ref.revision, ref.digest);
      check(target && typeof target.body === "string" && sha(target.body) === ref.digest);
      const parent = Number(target.position);
      if (kind === "supersedes") {
        check(target.author === author && (!retry || target.replacement === retry));
        retiring = parent;
      }
      check(!links.has(parent));
      links.set(parent, kind);
    };
    if (relations.supersedes) resolve(relations.supersedes, "supersedes");
    if (relations.disputes) resolve(relations.disputes, "disputes");
    check((relations.dependsOn?.length ?? 0) <= MAX_DEPENDENCIES);
    for (const ref of relations.dependsOn ?? []) resolve(ref, "depends");
    return links;
  }

  /** Identity, verification, new revision and time always come from the engine. */
  contribute(enrollment: string, author: string, requestId: string, body: string, grounds: string, relations: Relations = {}) {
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
    const existing = this.db.prepare("SELECT position,revision,body,grounds FROM knowledge_session_records WHERE request_hash=?").get(request);
    const links = this.resolveLinks(enrollment, author, relations, existing ? Number(existing.position) : undefined);
    const digest = sha(content);
    if (existing) {
      // A dismissed finding has no text left. Retrying its submission cannot publish it again.
      check(existing.body === content && existing.grounds === basis);
      const original = this.db.prepare("SELECT parent,kind FROM knowledge_session_links WHERE child=?").all(existing.position);
      check(original.length === links.size && original.every((row) => links.get(Number(row.parent)) === row.kind));
      return { revision: String(existing.revision), digest };
    }
    const revision = randomUUID();
    const inserted = this.db
      .prepare(`INSERT INTO knowledge_session_records(enrollment,revision,request_hash,author,digest,body,grounds,observed_at)
      VALUES(?,?,?,?,?,?,?,?)`)
      .run(enrollment, revision, request, author, digest, content, basis, Date.now());
    for (const [parent, kind] of links) {
      this.db
        .prepare("INSERT INTO knowledge_session_links(enrollment,child,parent,kind) VALUES(?,?,?,?)")
        .run(enrollment, inserted.lastInsertRowid, parent, kind);
    }
    return { revision, digest };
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
