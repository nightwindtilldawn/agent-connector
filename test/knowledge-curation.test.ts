import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { Projects } from "../src/messaging/projects.ts";

test("workbench curation pins owner sources, gates corrections, preserves withdrawals and suppresses stale retries", {
  skip: process.platform !== "win32",
}, () => {
  const project = mkdtempSync(join(tmpdir(), "knowledge-curation-"));
  const db = openDb(":memory:");
  try {
    const registry = new Projects(db);
    const root = registry.register(project);
    assert.ok(root.ok);
    const owner = new KnowledgeEnrollment(db);
    const store = new OwnerCuration(db, owner);
    const enrollment = randomUUID();
    const item = randomUUID();
    const a = { action: "submit", enrollment, item, id: item, predecessor: null, body: "The synthetic case has three cases." };
    assert.throws(() => store.change(a));
    owner.change({ action: "enroll", root: root.root, id: enrollment });
    for (const body of ["sk-syntheticOnly0123456789", "D:\\elsewhere\\synthetic.txt", "a1BC".repeat(12)])
      assert.throws(() => store.change({ ...a, body }), /Remove sensitive/);
    store.change(a);
    store.change(a);
    assert.equal(store.read(enrollment)[0].digest, createHash("sha256").update(a.body).digest("hex"));
    assert.throws(() => store.change({ ...a, body: "Different submission under same ID." }));
    const b = { ...a, action: "correct", id: randomUUID(), predecessor: item, grounds: "Source counted again", body: "The synthetic case has four cases." };
    store.change(b);
    store.change(b);
    assert.deepEqual(
      store.read(enrollment, item, b.id).map((r) => r.id),
      [item],
    );
    assert.deepEqual(store.read(enrollment, item, randomUUID()), []);
    assert.deepEqual(
      store.read(enrollment).map((r) => r.id),
      [b.id],
    );
    assert.deepEqual(
      store.read(enrollment, item).map((r) => r.id),
      [b.id, item],
    );
    assert.throws(() => store.change({ ...b, id: randomUUID() }));
    assert.throws(() => store.change({ ...b, action: "delete", predecessor: item }));
    const deletion = { ...b, action: "delete", predecessor: b.id };
    store.change(deletion);
    store.change(deletion);
    assert.deepEqual(store.read(enrollment, item), []);
    assert.throws(() => store.change(a));
    const next = randomUUID();
    const retained = { ...a, id: next, item: next };
    store.change(retained);
    owner.change({ id: enrollment, action: "withdraw" });
    assert.throws(() => store.read(enrollment));
    assert.throws(() => store.change(retained));
    assert.equal(owner.view().withdrawn[0]?.id, enrollment);
    assert.equal(db.prepare("SELECT body FROM knowledge_revisions WHERE id=?").get(next)?.body, a.body);
    owner.change({ action: "erase", id: enrollment });
    assert.equal(db.prepare("SELECT body FROM knowledge_revisions WHERE id=?").get(next)?.body, null);
    assert.deepEqual(owner.view().withdrawn, []);
    assert.ok(!JSON.stringify(db.prepare("SELECT * FROM audit_log").all()).includes("synthetic"));
  } finally {
    db.close();
    rmSync(project, { recursive: true, force: true });
  }
});
