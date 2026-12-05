// Historical pinned-source experiment. The task-collection experiment supplies a different source resolver to the same writer.
import { openDb } from "../../src/db.ts";
import { type PinnedReadGrant, PinnedSourceReads } from "../../src/knowledge/pinned-source.ts";
import { createObservationWriter } from "./observation-writer.ts";

export function createProposalFixture() {
  const db = openDb(":memory:");
  const write = createObservationWriter(db);
  const pins = new PinnedSourceReads(db);
  const grants = new Map<string, PinnedReadGrant & { operation: "read" | "propose" }>();
  type Context = Parameters<typeof pins.read>[1];
  return {
    db,
    grants,
    propose(context: Context, input: unknown) {
      if (!context || !input || typeof input !== "object" || Array.isArray(input)) return null;
      const { requestId, ...observation } = input as Record<string, unknown>;
      return write(context.unit, requestId, observation, finding => {
        const grant = grants.get(context.unit);
        if (grant?.operation !== "propose" || grant.digest !== finding.digest) return null;
        const evidence = pins.read(grant, context, finding.revision);
        if (!evidence) return null;
        const project = db.prepare("SELECT root FROM knowledge_enrollments WHERE id=?").get(grant.enrollment)?.root;
        return typeof project === "string" ? { project, evidence, enrollment: grant.enrollment, audience: grant.audience, collection: null } : null;
      });
    },
  };
}
