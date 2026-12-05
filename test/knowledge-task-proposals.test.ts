import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createObservationWriter } from "../experiments/claude-qualification/observation-writer.ts";
import { createTaskCollectionFixture } from "../experiments/claude-qualification/task-collection-reads.ts";
import { openDb } from "../src/db.ts";
import { projectEvidence } from "../src/knowledge/pinned-source.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { Projects } from "../src/messaging/projects.ts";

const windows = { skip: process.platform !== "win32" };

test("a fresh writer preserves live retries and the project's proposal cap across ledger reopen", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ac-durable-proposal-"));
  const file = join(root, "ledger.sqlite");
  const db = openDb(file);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const quote = "Generated violet observation";
  const digest = createHash("sha256").update(quote).digest("hex");
  const revision = randomUUID();
  const evidence = projectEvidence({ source: revision, revision, digest, quote, observedAt: Date.now() });
  const scope = { evidence, enrollment: randomUUID(), collection: randomUUID(), audience: randomUUID(), project: root };
  const finding = { kind: "observation", revision, digest, start: 0, end: 9 };
  const unit = randomUUID(),
    request = randomUUID();
  // Only this writer-level test models source authorization. The native trial runs the task resolver.
  try {
    const write = createObservationWriter(db);
    const first = write(unit, request, finding, () => scope);
    assert.ok(first);
    const peer = new DatabaseSync(file);
    try {
      const other = createObservationWriter(peer);
      assert.deepEqual(
        other(unit, request, finding, () => scope),
        first,
      );
      assert.equal(
        other(unit, request, { ...finding, end: 8 }, () => scope),
        null,
      );
      assert.ok(other(unit, randomUUID(), finding, () => scope));
      assert.equal(
        write(unit, randomUUID(), finding, () => scope),
        null,
      );
    } finally {
      peer.close();
    }
  } finally {
    db.close();
  }
  const reopened = new DatabaseSync(file);
  try {
    const write = createObservationWriter(reopened);
    assert.equal(
      write(unit, request, finding, () => null),
      null,
      "a stored receipt does not restore a grant",
    );
    const newRevision = randomUUID();
    const next = { ...scope, enrollment: randomUUID(), collection: randomUUID(), evidence: { ...evidence, source: newRevision, revision: newRevision } };
    const nextFinding = { ...finding, revision: newRevision };
    assert.ok(write(randomUUID(), randomUUID(), nextFinding, () => next));
    assert.equal(
      write(randomUUID(), randomUUID(), nextFinding, () => next),
      null,
      "project ceiling survives new units, enrollments and writer instances",
    );
    assert.equal(reopened.prepare("SELECT count(*) AS n FROM fixture_candidates").get()?.n, 3);
    assert.equal(reopened.prepare("SELECT count(*) AS n FROM audit_log WHERE action='propose'").get()?.n, 3);
  } finally {
    reopened.close();
  }
});
function setup(t: TestContext) {
  const temp = realpathSync.native(tmpdir());
  const a = mkdtempSync(join(temp, "ac-task-propose-"));
  const b = join(a, "project-b");
  mkdirSync(b);
  const scope = { unit: randomUUID(), enrollment: randomUUID(), collection: randomUUID(), audience: randomUUID(), expiresAt: Date.now() + 60000 };
  const fixture = createTaskCollectionFixture({ ...scope, operations: ["propose"] });
  const { db } = fixture;
  t.after(() => {
    db.close();
    const target = realpathSync.native(a);
    assert.ok(target === a && dirname(target) === temp && basename(target).startsWith("ac-task-propose-"));
    rmSync(target, { recursive: true });
  });
  const projects = new Projects(db);
  const projectA = projects.register(a);
  const projectB = projects.register(b);
  assert.ok(projectA.ok && projectB.ok);
  const owner = new KnowledgeEnrollment(db);
  const curation = new OwnerCuration(db, owner);
  const body = "🌱 measured violet";
  const digest = createHash("sha256").update(body).digest("hex");
  const classify = db.prepare("INSERT INTO fixture_record_scope(enrollment,item,collection,audience) VALUES(?,?,?,?)");
  function submit(enrollment: string, collection: string | null, audience: string) {
    const revision = randomUUID();
    curation.change({ action: "submit", id: revision, item: revision, enrollment, body, predecessor: null });
    if (collection) classify.run(enrollment, revision, collection, audience);
    return { kind: "observation", revision, digest, start: 0, end: 1 };
  }
  const foreign = randomUUID();
  owner.change({ action: "enroll", root: projectB.root, id: foreign });
  const foreignSource = submit(foreign, scope.collection, scope.audience);
  owner.change({ action: "withdraw", id: foreign });
  owner.change({ action: "enroll", root: projectA.root, id: scope.enrollment });
  const finding = submit(scope.enrollment, scope.collection, scope.audience);
  const caller = { unit: scope.unit, audience: scope.audience, workspace: b };
  const count = () => db.prepare("SELECT count(*) AS n FROM fixture_candidates").get()?.n;
  return { db, owner, curation, submit, fixture, projectA, scope, finding, foreignSource, caller, count };
}

test("proposal authority intersects task, operation, exact source and recipients while working in B", windows, (t) => {
  const { db, submit, fixture, scope, finding, foreignSource, caller, count } = setup(t);
  const request = randomUUID();
  const readUnit = { ...caller, unit: randomUUID() };
  const readOnly = fixture.authorize({ ...scope, unit: readUnit.unit, operations: ["read"] });
  assert.equal(fixture.read(caller, finding.revision, finding.digest), null);
  assert.equal(readOnly.propose(readUnit, finding, request), null);
  for (const actor of [null, readUnit, { ...caller, audience: randomUUID() }]) assert.equal(fixture.propose(actor, finding, request), null);
  for (const invalid of [
    foreignSource,
    submit(scope.enrollment, null, scope.audience),
    submit(scope.enrollment, randomUUID(), scope.audience),
    submit(scope.enrollment, scope.collection, randomUUID()),
    { ...finding, kind: "verified" },
    { ...finding, status: "approved" },
    { ...finding, text: "untrusted content" },
    { ...finding, enrollment: randomUUID() },
    { ...finding, unit: randomUUID() },
    { ...finding, requestId: request },
    { ...finding, digest: "0".repeat(64) },
    { ...finding, start: 1, end: 2 },
    { ...finding, end: 257 },
  ])
    assert.equal(fixture.propose(caller, invalid, request), null);
  assert.equal(fixture.propose(caller, finding, "invalid"), null);
  assert.equal(count(), 0);
  const ack = fixture.propose(caller, finding, request);
  assert.ok(ack);
  assert.deepEqual(ack, { id: ack.id, status: "candidate" });
  const row = db.prepare("SELECT * FROM fixture_candidates WHERE id=?").get(ack.id);
  assert.deepEqual(
    { ...row },
    {
      id: ack.id,
      unit: scope.unit,
      request,
      project: row?.project,
      enrollment: scope.enrollment,
      collection: scope.collection,
      audience: scope.audience,
      item: finding.revision,
      revision: finding.revision,
      digest: finding.digest,
      start: 0,
      end: 1,
      kind: "observation",
      status: "candidate",
    },
  );
  assert.match(String(row?.project), /^[a-f0-9]{64}$/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_revisions WHERE id=?").get(ack.id)?.n, 0);
  assert.deepEqual(fixture.propose({ unit: caller.unit, audience: caller.audience }, finding, request), ack);
  fixture.revoke();
  assert.equal(fixture.propose(caller, finding, request), null);
  assert.equal(count(), 1);
});

test("proposal limits and replay survive worker changes, source changes and project re-enrollment", windows, (t) => {
  const { db, owner, curation, submit, fixture, projectA, scope, finding, caller, count } = setup(t);
  const request = randomUUID();
  const first = fixture.propose(caller, finding, request);
  assert.ok(first);
  const longer = { ...finding, end: 3 };
  assert.equal(fixture.propose(caller, longer, request), null);
  assert.ok(fixture.propose(caller, longer, randomUUID()));
  assert.equal(fixture.propose({ ...caller, workspace: projectA.root }, finding, randomUUID()), null);
  assert.deepEqual(fixture.propose(caller, finding, request), first);
  const next = randomUUID();
  curation.change({
    action: "correct",
    enrollment: scope.enrollment,
    item: finding.revision,
    predecessor: finding.revision,
    id: next,
    body: "🌱 measured violet",
    grounds: "Synthetic successor.",
  });
  assert.equal(fixture.propose(caller, finding, request), null);
  assert.equal(fixture.propose(caller, { ...finding, revision: next }, request), null);
  owner.change({ action: "withdraw", id: scope.enrollment });
  const enrollment = randomUUID();
  owner.change({ action: "enroll", id: enrollment, root: projectA.root });
  const current = submit(enrollment, scope.collection, scope.audience);
  const second = { ...caller, unit: randomUUID() };
  const unit = fixture.authorize({ ...scope, enrollment, unit: second.unit, operations: ["propose"] });
  assert.ok(unit.propose(second, current, request));
  assert.equal(unit.propose(second, { ...current, end: 3 }, randomUUID()), null);
  t.mock.timers.enable({ apis: ["Date"], now: scope.expiresAt });
  assert.equal(unit.propose(second, current, request), null);
  assert.equal(count(), 3);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='propose'").get()?.n, 3);
});

test("late withdrawal rolls back candidate and capacity and blocks an earlier receipt", windows, (t) => {
  const { db, fixture, finding, caller, count } = setup(t);
  const request = randomUUID();
  db.exec("CREATE TRIGGER withdraw_after_write AFTER INSERT ON fixture_candidates BEGIN DELETE FROM fixture_record_scope; END");
  assert.equal(fixture.propose(caller, finding, request), null);
  assert.equal(count(), 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='propose'").get()?.n, 0);
  db.exec("DROP TRIGGER withdraw_after_write");
  const accepted = fixture.propose(caller, finding, request);
  assert.ok(accepted);
  db.exec("CREATE TRIGGER withdraw_on_replay AFTER INSERT ON audit_log WHEN NEW.action='proposal-replay' BEGIN DELETE FROM fixture_record_scope; END");
  assert.equal(fixture.propose(caller, finding, request), null);
  assert.equal(count(), 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='proposal-denied' AND subject=?").get(caller.unit)?.n, 2);
});
