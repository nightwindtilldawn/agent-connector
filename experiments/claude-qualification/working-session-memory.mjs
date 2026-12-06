// Host side of the generated coding task. The launcher admits a single relay before dispatch.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OwnerCuration } from "../../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../../src/knowledge/enrollment.ts";
import { Projects } from "../../src/messaging/projects.ts";
import { createTaskCollectionFixture } from "./task-collection-reads.ts";

const string = { type: "string" };
const tool = (name, description, properties) => ({
  name, description, inputSchema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
});
export const workingSessionTools = [
  tool("memory_search", "Find current shared project sources by case-insensitive literal substring. Use a short keyword.", { query: string }),
  tool("memory_get_source", "Retrieve the exact shared source identified by a search result.", { revision: string, digest: string }),
  tool("memory_propose", "Submit an unverified implementation observation. Cite one unique, verbatim excerpt of at most 256 characters from a source you retrieved. Describe the new finding in your own words.", {
    revision: string, digest: string, excerpt: string, observation: string,
  }),
];

export function createWorkingSessionMemory({ root, workspace, sourceText, withheld = false, useKeywords = false }) {
  assert.equal(realpathSync.native(workspace), workspace);
  assert.equal(dirname(workspace), root);
  const scope = { enrollment: randomUUID(), unit: randomUUID(), collection: randomUUID(), audience: randomUUID(),
    operations: ["search", "read", "propose"], expiresAt: Date.now() + 15 * 60_000 };
  const context = { unit: scope.unit, audience: scope.audience };
  const fixture = createTaskCollectionFixture(scope, undefined, root);
  const { db } = fixture;
  const revision = randomUUID();
  let reading;
  let pendingObservation;
  try {
    const registered = new Projects(db).register(workspace);
    assert.ok(registered.ok);
    const enrollment = new KnowledgeEnrollment(db);
    enrollment.change({ action: "enroll", root: registered.root, id: scope.enrollment });
    new OwnerCuration(db, enrollment).change({ action: "submit", enrollment: scope.enrollment, id: revision, item: revision, predecessor: null, body: sourceText });
    if (!withheld) db.prepare("INSERT INTO fixture_record_scope VALUES (?,?,?,?)").run(scope.enrollment, revision, scope.collection, scope.audience);
    // Store the added observation in the existing writer's candidate + audit transaction.
    // Ending this disposable SQLite connection removes the trigger and the private callback.
    db.function("working_observation", () => {
      assert.equal(typeof pendingObservation, "string");
      return pendingObservation;
    });
    db.exec(`ALTER TABLE fixture_candidates ADD COLUMN observation TEXT;
      CREATE TEMP TRIGGER record_working_observation AFTER INSERT ON fixture_candidates BEGIN
        UPDATE fixture_candidates SET observation=working_observation() WHERE id=NEW.id;
      END;`);
  } catch (error) {
    db.close();
    throw error;
  }

  function call(name, args) {
    const descriptor = workingSessionTools.find(tool => tool.name === name);
    if (!descriptor || !args || typeof args !== "object" || Array.isArray(args)) return null;
    const fields = descriptor.inputSchema.required;
    if (Object.keys(args).length !== fields.length || !fields.every(key => Object.hasOwn(args, key) && typeof args[key] === "string")) return null;
    if (name === "memory_search") return fixture.search(context, args.query, undefined, useKeywords);
    if (name === "memory_get_source") {
      const source = fixture.read(context, args.revision, args.digest);
      if (source) reading = source;
      return source;
    }
    const { digest, revision, observation, excerpt } = args;
    if (!reading || reading.revision !== revision || reading.digest !== digest || !excerpt.trim() || Array.from(excerpt).length > 256 ||
        !observation.trim() || observation.length > 1200 || /\p{Cc}/u.test(observation.replace(/[\n\r\t]/g, ""))) return null;
    const at = reading.quote.indexOf(excerpt);
    if (at < 0 || reading.quote.lastIndexOf(excerpt) !== at) return null;
    const start = Array.from(reading.quote.slice(0, at)).length;
    pendingObservation = observation.trim();
    try {
      return fixture.propose(context, { kind: "observation", revision, digest, start, end: start + Array.from(excerpt).length }, randomUUID());
    } finally {
      pendingObservation = undefined;
    }
  }

  function finish() {
    fixture.revoke();
    const seed = sourceText.trim();
    const digest = createHash("sha256").update(seed).digest("hex");
    try {
      assert.equal(fixture.read(context, revision, digest), null);
      assert.equal(fixture.propose(context, { kind: "observation", revision, digest, start: 0, end: 1 }, randomUUID()), null);
    } finally {
      db.close();
    }
    const saved = new DatabaseSync(join(root, "proposal-fixture.sqlite"), { readOnly: true });
    try {
      const rows = saved.prepare("SELECT * FROM fixture_candidates ORDER BY rowid").all();
      const candidates = rows.map(row => ({
        observation: row.observation, excerpt: Array.from(seed).slice(row.start, row.end).join(""),
        revision: row.revision, digest: row.digest, status: row.status,
      }));
      const events = saved.prepare("SELECT action,subject,reason,outcome FROM audit_log ORDER BY id").all();
      const searches = events.filter(e => e.action === "search" && e.subject === scope.unit && e.outcome === "admitted");
      const reads = events.filter(e => e.action === "read" && e.subject === scope.unit && e.outcome === "admitted");
      const proposals = events.filter(e => e.action === "propose" && e.reason === scope.unit && e.outcome === "candidate");
      const debits = saved.prepare("SELECT project FROM knowledge_read_debits WHERE unit=?").all(scope.unit);
      assert.equal(debits.length, searches.length + reads.length);
      const provenanceMatched = rows.length === 1 && !!reading && rows.every(row =>
        row.unit === scope.unit && row.collection === scope.collection && row.audience === scope.audience && row.enrollment === scope.enrollment &&
        row.item === revision && row.revision === reading.revision && row.digest === digest && row.digest === reading.digest &&
        row.status === "candidate" && typeof row.observation === "string" && proposals.some(e => e.subject === row.id) &&
        debits.some(d => d.project === row.project));
      return { candidate: candidates.length === 1 ? candidates[0] : null, candidates, provenanceMatched, searchCalls: searches.length,
        readCalls: reads.length, readDebits: debits.length, proposalAudit: proposals.length, revokedAccessDenied: true };
    } finally {
      saved.close();
    }
  }
  const tools = workingSessionTools.map(tool => useKeywords && tool.name === "memory_search" ?
    { ...tool, description: "Search the authorized collection by phrase or keywords. Returns source revision and digest handles." } : tool);
  return { tools, call, revoke: fixture.revoke, finish };
}
