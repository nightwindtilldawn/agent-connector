// Offline paired experiment. For the control copy just this file to the same path at d2f0408f and pass --control.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db.ts";
import { KnowledgeEnrollment } from "../../src/knowledge/enrollment.ts";
import { SessionRecords } from "../../src/knowledge/session-records.ts";
import { Projects } from "../../src/messaging/projects.ts";
import * as review from "../../src/team-review-history.ts";
import { toolResultText } from "../../src/tool-text.ts";
import { writeTransaction } from "../../src/transaction.ts";

const control = process.argv.includes("--control");
const bytes = (x: unknown) => Buffer.byteLength(toolResultText(x));
const folder = mkdtempSync(join(tmpdir(), "ac-memory-study-"));
const file = join(folder, "case.db");
const id = randomUUID();
let db = openDb(file);
try {
  const project = new Projects(db).register(folder);
  assert.ok(project.ok);
  new KnowledgeEnrollment(db).change({ action: "enroll", id, root: project.root });
  let store = new SessionRecords(db, new KnowledgeEnrollment(db));
  type Ref = { revision: string; digest: string };
  const add = (body: string, relations?: { dependsOn?: Ref[]; supersedes?: Ref; disputes?: Ref }) =>
    writeTransaction(db, () =>
      control
        ? store.contribute(id, "worker", randomUUID(), body, "synthetic trial")
        : store.contribute(id, "worker", randomUUID(), body, "synthetic trial", relations),
    );
  const expected = new Set<string>();
  const stale: Ref[] = [];
  const topic = "🧭".repeat(260) + " protocol ";
  const keep = (ref: Ref) => expected.add(ref.revision);
  for (let i = 0; i < 24; i++) {
    const source = add(topic + "observation " + i);
    const plan = add(topic + "plan " + i, { dependsOn: [source] });
    const decision = add(topic + "decision " + i, { dependsOn: [plan] });
    if (i % 3 === 0) {
      store.hide(id, source.revision, source.digest, source.revision);
      stale.push(plan, decision);
    } else if (i % 3 === 1) {
      const fresh = add(topic + "revision " + i, { supersedes: source });
      keep(fresh);
      keep(add(topic + "rechecked " + i, { dependsOn: [fresh] }));
      stale.push(source, plan, decision);
    } else for (const ref of [source, plan, decision]) keep(ref);
  }
  const opinion = add("contradiction A");
  const dissent = add("contradiction B", { disputes: opinion });
  for (let i = 0; i < 12; i++) add("duplicate claim");
  const root = add("cycle root");
  const child = add("cycle child", { dependsOn: [root] });
  let cycleRejected = false;
  try {
    add("cycle replacement", { dependsOn: [child], supersedes: root });
  } catch (e) {
    if (!(e instanceof Error) || e.message !== "Memory operation unavailable.") throw e;
    cycleRejected = true;
  }
  const interrupted = "interrupted update";
  assert.throws(
    () =>
      writeTransaction(db, () => {
        store.contribute(id, "worker", randomUUID(), interrupted, "fixture", control ? {} : { supersedes: root });
        throw Error("cancel before commit");
      }),
    /cancel before commit/,
  );
  db.close();
  db = openDb(file);
  store = new SessionRecords(db, new KnowledgeEnrollment(db));
  assert.equal(store.search(id, interrupted).rows.length, 0);
  assert.equal(store.get(id, child.revision, child.digest).body, "cycle child");
  function read(query: string) {
    const pages = [];
    let before: string | null = null;
    do {
      const page = store.search(id, query, before, !control);
      pages.push(page);
      before = page.next;
      assert.ok(pages.length < 150);
    } while (before);
    const rows = pages.flatMap((p) => p.rows);
    assert.equal(new Set(rows.map((r) => r.revision)).size, rows.length);
    return { rows, peakBytes: Math.max(...pages.map(bytes)), pages: pages.length, totalBytes: pages.map(bytes).reduce((n, b) => n + b, 0) };
  }
  const { rows, ...size } = read("protocol");
  const relevant = rows.filter((r) => expected.has(r.revision)).length;
  const staleGets = stale.filter((r) => {
    try {
      store.get(id, r.revision, r.digest);
      return true;
    } catch (e) {
      if (!(e instanceof Error) || e.message !== "Memory operation unavailable.") throw e;
      return false;
    }
  }).length;
  const warnings = [opinion, dissent].filter((r) => store.get(id, r.revision, r.digest).disputed).length;
  const duplicates = read("duplicate").rows.length;
  const hits = rows.filter((r) => r.excerpt.includes("protocol")).length;
  const history: review.ReviewHistory = {
    earlier: 0,
    rounds: Array.from({ length: 8 }, (_, i) => ({
      proposal: "proposal-" + i,
      revision: 1,
      verdict: "changes-requested",
      at: "2026-01-01T00:00:00.000Z",
      onCurrent: false,
      mine: false,
      findings: [{ blocking: true, text: "missing check " + i + " " + "測".repeat(280) }],
      answer: { proposal: "proposal-" + (i + 1), summary: "repaired " + i + " " + "x".repeat(350), limitations: "pending rerun " + i },
    })),
    changes: {
      since: "proposal-7",
      evidenceRemoved: [{ label: "before", ref: "before.txt" }],
      evidenceAdded: [{ label: "after", ref: "after.txt" }],
      criteriaChanged: [1],
    },
  };
  const handoff = control ? history : review.compactReviewHistory(history);
  const latest = handoff.rounds.at(-1)!;
  assert.ok(
    latest.findings[0].text.startsWith("missing check 7") &&
      latest.answer?.summary?.startsWith("repaired 7") &&
      latest.answer.limitations === "pending rerun 7",
  );
  assert.deepEqual(handoff.changes, history.changes);
  assert.equal(relevant, expected.size);
  assert.equal(staleGets, control ? 40 : 0);
  assert.equal(rows.length - relevant, staleGets);
  assert.equal(hits, control ? 0 : rows.length);
  assert.equal(warnings, control ? 0 : 2);
  assert.equal(duplicates, control ? 12 : 1);
  assert.equal(cycleRejected, !control);
  if (!control) assert.ok(size.peakBytes <= 4096 && bytes(handoff) <= 4096);
  console.log(
    JSON.stringify(
      {
        control,
        current: expected.size,
        relevant,
        returned: rows.length,
        staleGets,
        hits,
        ...size,
        warnings,
        duplicates,
        cycleRejected,
        rollback: true,
        reviewBytes: bytes(handoff),
        rounds: handoff.rounds.length,
        omitted: handoff.omitted,
      },
      null,
      2,
    ),
  );
} finally {
  if (db.isOpen) db.close();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}
