import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Db, openDb } from "../src/db.ts";
import { EnrollmentError } from "../src/knowledge/enrollment.ts";
import { ProjectTrust } from "../src/knowledge/project-trust.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";

const reader = { agent: "one", profile: "desktop-v1", read: true, contribute: false };
const writer = { agent: "two", profile: "local-v1", read: false, contribute: true };
const unit = () => ({ agent: reader.agent, sessionId: randomUUID() });
const v34 = MIGRATIONS.filter((m) => m.version <= 34);
const pin = (u: ReturnType<typeof unit>) =>
  createHash("sha256")
    .update(JSON.stringify([u.agent, u.sessionId]))
    .digest("hex");
function enroll(db: Db) {
  const id = randomUUID();
  db.prepare("INSERT INTO knowledge_enrollments(id, root, enrolled_at) VALUES(?, 'generated', 1)").run(id);
  return id;
}
function commit(db: Db, fn: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

test("v34 keeps manual access, never migrates a grant, and carries forward attributable revocations only", (t) => {
  const db = openDb(":memory:", v34);
  t.after(() => db.close());
  const id = enroll(db);
  const revoked = unit(),
    allowed = unit(),
    unpinned = unit();
  for (const u of [revoked, allowed, unpinned]) {
    const subject = randomUUID();
    const audit = db.prepare("INSERT INTO audit_log(at, actor, action, subject, outcome) VALUES (1, ?, ?, ?, ?)");
    audit.run(JSON.stringify({ kind: "agent-session", ...u }), "project_memory_request", subject, "requested");
    audit.run('{"kind":"user"}', "project-memory-allow", subject, "allowed");
    if (u !== allowed) audit.run('{"kind":"user"}', "project-memory-revoke", subject, "revoked");
    if (u !== unpinned) db.prepare("INSERT INTO knowledge_session_scopes VALUES(?,?)").run(pin(u), id);
  }
  assert.ok(migrate(db).includes(35));
  assert.deepEqual(migrate(db), []);
  const trust = new ProjectTrust(db);
  const view = trust.view(id);
  assert.equal(view.mode, "manual");
  assert.equal(view.configured, true);
  assert.deepEqual(view.rules, []);
  assert.deepEqual(view.exclusions, [revoked]);
  assert.equal(view.history[0].action, "exclude");
  assert.equal(trust.check(id, allowed).rule, undefined);
  commit(db, () => trust.save(id, 0, "project", [reader]));
  assert.equal(trust.check(id, revoked).rule, undefined);
  assert.deepEqual(trust.check(id, allowed).rule, reader);
  assert.deepEqual(db.prepare("pragma foreign_key_check").all(), []);
  assert.throws(() => migrate(db, v34), /newer/);
});

test("upgrading before the first scope pin does not require any prior session audit", (t) => {
  const db = openDb(
    ":memory:",
    MIGRATIONS.filter((m) => m.version < 34),
  );
  t.after(() => db.close());
  const id = enroll(db);
  db.exec("DROP TABLE audit_log");
  assert.ok(migrate(db).includes(35));
  const view = new ProjectTrust(db).view(id);
  assert.equal(view.mode, "manual");
  assert.equal(view.configured, true);
  assert.deepEqual(view.rules, []);
});

test("late schema failure rolls back to 34 and can be retried", (t) => {
  const db = openDb(":memory:", v34);
  t.after(() => db.close());
  const id = enroll(db);
  db.exec("CREATE TRIGGER knowledge_trust_end AFTER INSERT ON knowledge_enrollments BEGIN SELECT 1; END;");
  assert.throws(() => migrate(db), /already exists/);
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 34);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE 'knowledge_trust%'").get()?.n, 1);
  db.exec("DROP TRIGGER knowledge_trust_end");
  migrate(db);
  assert.equal(new ProjectTrust(db).view(id).mode, "manual");
});

test("new enrollment drafts do not authorize; independent provider rights and exclusions survive reopening", (t) => {
  const root = mkdtempSync(join(tmpdir(), "memory-policy-"));
  const path = join(root, "fixture.sqlite");
  let db = openDb(path);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const id = enroll(db),
    a = unit(),
    b = unit();
  const first = new ProjectTrust(db);
  assert.deepEqual(first.view(id), { mode: "project", configured: false, revision: 0, rules: [], exclusions: [], history: [] });
  assert.equal(first.check(id, a).rule, undefined);
  const disabled = { ...reader, agent: "three", read: false };
  commit(db, () => first.save(id, 0, "project", [reader, writer, disabled]));
  commit(db, () => first.exclude(id, a));
  db.close();
  db = openDb(path);
  const trust = new ProjectTrust(db);
  assert.deepEqual(trust.view(id).rules, [reader, writer]);
  assert.equal(trust.check(id, a).excluded, true);
  assert.equal(trust.check(id, a).rule, undefined);
  assert.deepEqual(trust.check(id, b).rule, reader);
  assert.deepEqual(trust.check(id, { ...a, agent: writer.agent }).rule, writer);
  for (const agent of ["three", "unregistered"]) assert.equal(trust.check(id, { ...a, agent }).rule, undefined);
  assert.throws(() => commit(db, () => trust.save(id, 1, "manual", [])), EnrollmentError);
  commit(db, () => trust.save(id, 2, "manual", []));
  assert.deepEqual(trust.view(id).rules, []);
  assert.equal(trust.check(id, b).rule, undefined);
  commit(db, () => trust.save(id, 3, "project", [reader]));
  assert.equal(trust.check(id, a).excluded, true);
  commit(db, () => trust.restore(id, 4, a));
  assert.deepEqual(trust.check(id, a).rule, reader);
  commit(db, () => trust.exclude(id, a));
  assert.throws(() => commit(db, () => trust.restore(id, 4, a)), EnrollmentError);
  assert.equal(trust.check(id, a).excluded, true);
});

test("renewing an exclusion invalidates a pending restore without duplicating the exclusion", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const trust = new ProjectTrust(db),
    id = enroll(db),
    a = unit();
  commit(db, () => trust.exclude(id, a));
  const first = trust.view(id);
  commit(db, () => trust.exclude(id, a));
  assert.throws(() => commit(db, () => trust.restore(id, first.revision, a)), EnrollmentError);
  assert.deepEqual(trust.view(id), { ...first, revision: first.revision + 1 });
});

test("authorization history is scoped, ordered and bounded; audit failure aborts a permission change", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const trust = new ProjectTrust(db),
    id = enroll(db);
  assert.throws(() => trust.save(id, 0, "project", [reader]), EnrollmentError);
  assert.throws(() => commit(db, () => trust.save(id, 0, "project", [reader, reader])), EnrollmentError);
  assert.throws(() => commit(db, () => trust.save(id, 0, "manual", [reader])), EnrollmentError);
  db.exec("CREATE TRIGGER reject_history BEFORE INSERT ON knowledge_trust_events WHEN NEW.action='rule' BEGIN SELECT RAISE(ABORT,'fixture failure'); END;");
  assert.throws(() => commit(db, () => trust.save(id, 0, "project", [reader])), /fixture failure/);
  assert.equal(trust.view(id).revision, 0);
  assert.deepEqual(trust.view(id).history, []);
  assert.equal(trust.check(id, unit()).rule, undefined);
  db.exec("DROP TRIGGER reject_history");
  commit(db, () => {
    for (let i = 0; i < 55; i++) trust.record(id, { action: "inherit", agent: "one", sessionId: "session-" + i, read: true, contribute: false });
  });
  const history = trust.view(id).history;
  assert.equal(history.length, 50);
  assert.equal(history[0].sessionId, "session-54");
  assert.equal(history[49].sessionId, "session-5");
  assert.equal(history[0].read, true);
  assert.equal(history[0].contribute, false);
  assert.equal(trust.view(id).revision, 0);
});

test("removing a registration retires its policy; re-enrolling the same path never restores consent", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  db.exec("INSERT INTO agent_project_folders(root,display,created_at) VALUES('generated','generated',1)");
  const trust = new ProjectTrust(db),
    id = enroll(db),
    a = unit();
  commit(db, () => trust.save(id, 0, "project", [reader]));
  commit(db, () => trust.exclude(id, a));
  db.exec("DELETE FROM agent_project_folders");
  assert.throws(() => trust.check(id, a), EnrollmentError);
  for (const table of ["knowledge_trust", "knowledge_trust_rules", "knowledge_trust_exclusions", "knowledge_trust_events"]) {
    assert.equal(db.prepare("SELECT count(*) AS n FROM " + table).get()?.n, 0);
  }
  const next = enroll(db);
  assert.equal(trust.check(next, a).rule, undefined);
  assert.deepEqual(trust.view(next).history, []);
  assert.throws(() => commit(db, () => trust.save(id, 2, "project", [reader])), EnrollmentError);
});
