// Pin the unmodified selectors and store, including actual grant checks and visible UTF-8 rendering.
// This is an isolated regression fixture, not a delivery to a model or a new qualification.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { ClaudeTaskReads, contextTerms, type ReadUnitGrant, TASK_LIFETIME_MS } from "../src/knowledge/task-reads.ts";
import { Projects } from "../src/messaging/projects.ts";
import { type ContextDelivery, contextText } from "../src/tool-text.ts";

const selectors = ["substring-v1", "fts5-bm25-v1"];
const enabled = "Weather v1 polling limit enabled. Note x";
const disabled = "Weather v1 polling limit disabled. Note x";

function fixture(run: (store: ReturnType<typeof setup>) => void) {
  const db = openDb(":memory:");
  const folder = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-p0-"));
  try {
    run(setup(db, folder));
  } finally {
    db.close();
    rmdirSync(folder);
  }
}
function setup(db: ReturnType<typeof openDb>, folder: string) {
  const project = new Projects(db).register(folder);
  assert.ok(project.ok);
  const enrollment = randomUUID(),
    audience = randomUUID(),
    profile = createHash("sha256").update("synthetic test").digest("hex");
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: project.root });
  const curator = new OwnerCuration(db, owner);
  const reads = new ClaudeTaskReads(db);
  const collection = reads.configure(enrollment, { name: "Synthetic", audience, includeNew: true }, null).collection!.id;
  const { epoch } = reads.setTrust(profile, null);
  // Preserve input order on BM25 ties, even when a whole pair is submitted in the same millisecond.
  // Only timestamps on synthetic revisions are changed. Grant and meter clocks remain untouched.
  let tick = 1760000000000;
  const stamp = db.prepare("UPDATE knowledge_revisions SET observed_at=? WHERE id=?");
  function add(body: string, previous?: string) {
    const id = randomUUID();
    const action = previous
      ? { action: "correct", item: previous, predecessor: previous, expectedCollection: collection, grounds: "Fixture correction" }
      : { action: "submit", item: id, predecessor: null, intakeCollection: collection };
    curator.change({ ...action, id, enrollment, body });
    assert.equal(stamp.run(++tick, id).changes, 1);
    return id;
  }
  function issue(context?: ReadUnitGrant["context"]) {
    assert.ok(epoch);
    const launchedAt = Date.now();
    const grant: ReadUnitGrant = {
      unit: randomUUID(),
      enrollment,
      audience,
      profile,
      collection,
      epoch,
      launchedAt,
      expiresAt: launchedAt + TASK_LIFETIME_MS,
      operations: context ? ["context"] : ["search"],
      context,
    };
    reads.grant(grant);
    return grant;
  }
  function packet(selector: string, delivery: ContextDelivery, budget: number, query = "polling") {
    const grant = issue({ query, selector, delivery, budget });
    const result = reads.context(grant, randomUUID(), () => true, delivery === "push" ? "adapter" : "agent");
    assert.ok(result);
    assert.ok(Buffer.byteLength(contextText(result, delivery)) <= budget);
    for (const item of result.entries) assert.equal(item.status, "current");
    return result;
  }
  return { add, packet, manual: (query: string) => reads.search(issue(), query, randomUUID(), () => true)?.matches.length };
}

// The store enrolls only a registered local drive on Windows.
const windows = { skip: process.platform !== "win32" };
test("P0 R01 P01 baseline — 7 cases × 2 selectors × 2 renderers × 2 budgets", windows, () => {
  let count = 0;
  function matrix(store: ReturnType<typeof setup>, expected: string[], kind: "ordinary" | "boundary" | "long" = "ordinary") {
    for (const selector of selectors)
      for (const delivery of ["tool", "push"] as const)
        for (const budget of [2048, 4096]) {
          const packet = store.packet(selector, delivery, budget);
          const tightPush = kind === "boundary" && delivery === "push" && budget === 2048;
          assert.deepEqual(
            packet.entries.map((e) => e.revision),
            tightPush ? expected.slice(0, 1) : expected,
          );
          assert.ok(packet.entries.every((e) => e.truncated === (kind === "long")));
          if (kind === "boundary") {
            assert.equal(Buffer.byteLength(contextText(packet, delivery)), tightPush ? 1702 : delivery === "tool" ? 1910 : 2148);
          }
          count++;
        }
  }
  fixture((s) => {
    const on = s.add(enabled),
      off = s.add(disabled);
    matrix(s, [off, on]);
    for (let i = 1; i <= 1998; i++) s.add("Unrelated calendar note " + i);
    matrix(s, [off, on]);
    s.add("Unrelated calendar note 1999");
    matrix(s, [off]);
  });
  fixture((s) => {
    const on = s.add(enabled),
      off = s.add(disabled + "测".repeat(310));
    matrix(s, [off, on], "boundary");
  });
  for (const reversed of [false, true])
    fixture((s) => {
      const padding = "测".repeat(1600);
      s.add((reversed ? disabled : enabled) + padding);
      const last = s.add((reversed ? enabled : disabled) + padding);
      matrix(s, [last], "long");
    });
  fixture((s) => {
    const first = s.add(enabled),
      latest = s.add(disabled, first);
    matrix(s, [latest]);
  });
  assert.equal(count, 56);
});
test("P0 R05 baseline — Chinese grant rejection, literal search and distinct token matching", windows, () => {
  fixture((s) => {
    const body = "天气接口已取消轮询限流";
    s.add(body);
    assert.deepEqual(contextTerms("轮询"), []);
    for (const q of ["轮询", "轮询限流", body]) assert.equal(s.manual(q), 1);
    for (const selector of selectors)
      for (const delivery of ["tool", "push"] as const)
        for (const budget of [2048, 4096]) {
          assert.throws(() => s.packet(selector, delivery, budget, "轮询"), /unavailable/i);
          assert.equal(s.packet(selector, delivery, budget, "轮询限流").entries.length, selector === "substring-v1" ? 1 : 0);
          assert.equal(s.packet(selector, delivery, budget, body).entries.length, 1);
        }
  });
});
