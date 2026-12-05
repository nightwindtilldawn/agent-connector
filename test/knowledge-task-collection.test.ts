import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { createTaskCollectionFixture } from "../experiments/claude-qualification/task-collection-reads.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { Projects } from "../src/messaging/projects.ts";

for (const scenario of ["revocation", "expiry", "read-only", "shared limits", "source withdrawal at disclosure"])
  test("task collection reads enforce " + scenario + " on synthetic records", { skip: process.platform !== "win32" }, (t) => {
    const temp = realpathSync.native(tmpdir());
    const a = mkdtempSync(join(temp, "task-collection-"));
    const b = join(a, "nested-b");
    t.after(() => {
      const target = realpathSync.native(a);
      assert.ok(target === a && dirname(target) === temp && basename(target).startsWith("task-collection-"));
      rmSync(target, { recursive: true });
    });
    mkdirSync(b);
    const scope = { unit: randomUUID(), audience: randomUUID(), enrollment: randomUUID(), collection: randomUUID(), expiresAt: Date.now() + 60000 };
    const limits =
      scenario === "shared limits" ? { unit: { callsPerMinute: 2, items: 2, bytes: 4096 }, project: { callsPerMinute: 3, items: 3, bytes: 8192 } } : undefined;
    const fixture = createTaskCollectionFixture({ ...scope, operations: scenario === "read-only" ? ["read"] : ["search", "read"] }, limits);
    const { db } = fixture;
    t.after(() => db.close());
    const projects = new Projects(db);
    const projectA = projects.register(a);
    const projectB = projects.register(b);
    assert.ok(projectA.ok && projectB.ok);
    const enrollments = new KnowledgeEnrollment(db);
    const records = new OwnerCuration(db, enrollments);
    const classify = db.prepare("INSERT INTO fixture_record_scope(enrollment,item,collection,audience) VALUES(?,?,?,?)");
    const submit = (enrollment: string, body: string) => {
      const item = randomUUID();
      records.change({ action: "submit", id: item, item, enrollment, body, predecessor: null });
      return item;
    };
    const foreign = randomUUID();
    enrollments.change({ action: "enroll", root: projectB.root, id: foreign });
    const foreignItem = submit(foreign, "Violet B");
    classify.run(foreign, foreignItem, scope.collection, scope.audience);
    const foreignDigest = records.read(foreign, foreignItem).rows[0].digest;
    enrollments.change({ action: "withdraw", id: foreign });
    enrollments.change({ action: "enroll", root: projectA.root, id: scope.enrollment });
    const item = submit(scope.enrollment, "Violet A");
    classify.run(scope.enrollment, item, scope.collection, scope.audience);
    // Ineligible matches newer than the entire page must not displace even one eligible match.
    for (let i = 0; i < 12; i++) {
      const hidden = submit(scope.enrollment, "Violet private");
      if (i === 0) classify.run(scope.enrollment, hidden, randomUUID(), scope.audience);
      if (i === 1) classify.run(scope.enrollment, hidden, scope.collection, randomUUID());
    }
    const caller = { unit: scope.unit, audience: scope.audience };
    const digest = records.read(scope.enrollment, item).rows[0].digest;
    // Only one enrollment can be active. B's retained record still matches the same collection, audience and term.
    assert.equal(db.prepare("SELECT body FROM knowledge_revisions WHERE id=?").get(foreignItem)?.body, "Violet B");
    if (scenario === "source withdrawal at disclosure") {
      db.exec("CREATE TRIGGER withdraw_at_debit AFTER INSERT ON fixture_task_debits BEGIN DELETE FROM fixture_record_scope; END");
      assert.equal(fixture.search(caller, "violet"), null);
      assert.equal(fixture.read(caller, item, digest), null);
      assert.equal(db.prepare("SELECT count(*) AS n FROM fixture_task_debits").get()?.n, 0);
      assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE subject=? AND outcome='unavailable'").get(scope.unit)?.n, 2);
      return;
    }
    if (scenario === "shared limits") {
      const second = { ...caller, unit: randomUUID() };
      const peer = fixture.authorize({ ...scope, unit: second.unit, operations: ["read"] });
      assert.throws(() => fixture.authorize({ ...scope, enrollment: foreign, operations: ["read"] }));
      const retry = randomUUID();
      assert.deepEqual(fixture.search(caller, "violet", retry), [{ revision: item, digest }]);
      assert.deepEqual(fixture.search({ ...caller, workspace: b }, "violet", retry), [{ revision: item, digest }]);
      assert.equal(fixture.read(caller, item, digest)?.quote, "Violet A");
      assert.equal(fixture.read({ ...caller, workspace: b }, item, digest), null);
      assert.equal(peer.read(second, item, digest)?.quote, "Violet A");
      assert.equal(peer.read(second, item, digest), null);
      fixture.revoke();
      assert.equal(fixture.search(caller, "violet", retry), null);
      return;
    }
    if (scenario === "read-only") {
      assert.equal(fixture.read(caller, item, digest)?.quote, "Violet A");
      assert.equal(fixture.search(caller, "violet"), null);
      return;
    }
    for (const workspace of [a, b, undefined]) {
      const observed = { ...caller, workspace };
      assert.deepEqual(fixture.search(observed, "violet"), [{ revision: item, digest }]);
      assert.equal(fixture.read(observed, item, digest)?.quote, "Violet A");
      assert.equal(fixture.read(observed, foreignItem, foreignDigest), null);
    }
    for (const other of [null, { ...caller, unit: randomUUID() }, { ...caller, audience: randomUUID() }]) {
      assert.equal(fixture.search(other, "violet"), null);
      assert.equal(fixture.read(other, item, digest), null);
    }
    const successor = randomUUID();
    records.change({ action: "correct", enrollment: scope.enrollment, item, id: successor, predecessor: item, body: "Amber A", grounds: "Synthetic update" });
    assert.deepEqual(fixture.search(caller, "violet"), []);
    assert.equal(fixture.read(caller, item, digest), null);
    const [current] = fixture.search(caller, "amber") ?? [];
    assert.equal(current.revision, successor);
    assert.equal(fixture.read(caller, successor, digest), null);
    assert.equal(fixture.read(caller, successor, current.digest)?.quote, "Amber A");
    db.prepare("DELETE FROM fixture_record_scope WHERE item=?").run(item);
    assert.deepEqual(fixture.search(caller, "amber"), []);
    assert.equal(fixture.read(caller, successor, current.digest), null);
    classify.run(scope.enrollment, item, scope.collection, scope.audience);
    assert.equal(fixture.read(caller, successor, current.digest)?.revision, successor);
    if (scenario === "revocation") fixture.revoke();
    else t.mock.timers.enable({ apis: ["Date"], now: scope.expiresAt });
    assert.equal(fixture.search(caller, "amber"), null);
    assert.equal(fixture.read(caller, successor, current.digest), null);
  });
