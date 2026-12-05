import type { Db } from "../db.ts";
import type { ProjectEvidence } from "../api-types.ts";
import { Projects } from "../messaging/projects.ts";
import { KnowledgeEnrollment } from "./enrollment.ts";

/** Resolved by the engine for this read. No production route issues or consumes this grant yet. */
export interface PinnedReadGrant {
  unit: string;
  audience: string;
  enrollment: string;
  revision: string;
  digest: string;
  expiresAt: number;
}

/** Independently determined by the admitting adapter. Only revision is a tool argument. */
interface ReadContext {
  unit: string;
  audience: string;
  workspace: string;
}

type PinnedExcerpt = Omit<ProjectEvidence, "version" | "kind" | "provenance">;

export function projectEvidence(source: PinnedExcerpt): ProjectEvidence {
  return { version: 1, kind: "project-evidence", provenance: "owner-submission", ...source };
}

export class PinnedSourceReads {
  private readonly db: Db;
  private readonly projects: Projects;
  private readonly enrollment: KnowledgeEnrollment;

  constructor(db: Db) {
    this.db = db;
    this.projects = new Projects(db);
    this.enrollment = new KnowledgeEnrollment(db);
  }

  /** Call synchronously at disclosure after resolving current authority; never cache the result. */
  read(grant: PinnedReadGrant | null, context: ReadContext | null, revision: string) {
    if (
      !grant ||
      !context ||
      !context.unit ||
      !context.audience ||
      grant.unit !== context.unit ||
      grant.audience !== context.audience ||
      grant.revision !== revision
    )
      return null;
    const project = this.projects.placeUncached(context.workspace)?.project;
    if (!project || !this.enrollment.permits(grant.enrollment)) return null;
    const source = this.db
      .prepare(`SELECT r.item AS source, r.id AS revision, r.digest, r.observed_at AS observedAt, r.body AS quote
        FROM knowledge_revisions r JOIN knowledge_enrollments e ON e.id=r.enrollment
        WHERE e.id=? AND e.root=? AND e.withdrawn_at IS NULL AND r.id=? AND r.digest=? AND r.body IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM knowledge_revisions next WHERE next.enrollment=r.enrollment AND next.predecessor=r.id)`)
      .get(grant.enrollment, project.id, revision, grant.digest) as PinnedExcerpt | undefined;
    if (!source || !Number.isFinite(grant.expiresAt) || Date.now() >= grant.expiresAt) return null;
    return projectEvidence(source);
  }
}
