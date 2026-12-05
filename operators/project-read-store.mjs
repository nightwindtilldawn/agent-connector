import { ClaudeTaskReads } from "../src/knowledge/task-reads.ts";
import { APPROVED_PROJECT_QUERY } from "../src/knowledge/claude-task-launcher.ts";

const capacity = { callsPerMinute: 2, items: 2, bytes: 4096 };

// Called synchronously at the normal last-use peer check. The private host is the only
// ledger writer. The shared meter still verifies payload fingerprints, grant currency and limits.
export class ApprovedProjectReads extends ClaudeTaskReads {
  constructor(db, revision, digest) {
    super(db, { unit: capacity, project: capacity });
    this.requests = db.prepare("SELECT request FROM knowledge_read_debits WHERE unit=? ORDER BY rowid LIMIT 3");
    this.revision = revision;
    this.digest = digest;
  }
  search(caller, query, request, current) {
    const rows = caller && this.requests.all(caller.unit);
    if (!rows || query !== APPROVED_PROJECT_QUERY || rows.length > 2 || (rows.length && rows[0].request !== request)) return this.deny("search", caller);
    return super.search(caller, query, request, current);
  }
  read(caller, revision, digest, request, current) {
    const rows = caller && this.requests.all(caller.unit);
    if (!rows?.length || rows.length > 2 || revision !== this.revision || digest !== this.digest ||
      rows[0].request === request || (rows.length === 2 && rows[1].request !== request)) return this.deny("read", caller);
    return super.read(caller, revision, digest, request, current);
  }
}
