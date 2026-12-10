import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { ClaudeTaskReads, DEFAULT_READ_LIMITS, TASK_LIFETIME_MS, type ReadUnitGrant } from "../src/knowledge/task-reads.ts";
import { Projects } from "../src/messaging/projects.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";

const windows = { skip: process.platform !== "win32" };
const live = () => true;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
test("upgrading a populated v11 ledger preserves private records and access withdrawal history with no trust or grants", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  // The two version-1 base tables referenced by the existing migrations.
  db.exec("CREATE TABLE sessions(key TEXT PRIMARY KEY); CREATE TABLE files(agent TEXT,offset INTEGER,size INTEGER,mtime INTEGER,state TEXT)");
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version <= 11),
  );
  const id = randomUUID(),
    enrollment = randomUUID();
  db.prepare("INSERT INTO knowledge_revisions(id,enrollment,item,body,observed_at) VALUES(?,?,?,?,1)").run(id, enrollment, id, "Existing synthetic record");
  db.exec("INSERT INTO agent_access_revocations(subject,revoked_at) VALUES('integration:claude',1)");
  const throughRollout = MIGRATIONS.filter((m) => m.version <= 12);
  assert.deepEqual(migrate(db, throughRollout), [12]);
  assert.equal(db.prepare("SELECT body FROM knowledge_revisions WHERE id=?").get(id)?.body, "Existing synthetic record");
  const store = new ClaudeTaskReads(db);
  assert.deepEqual(store.view(), { profile: null, epoch: null, collection: null, units: [] });
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_read_items").get()?.n, 0);
  db.exec(
    "DELETE FROM agent_access_revocations; INSERT INTO agent_access_revocations(subject,revoked_at) VALUES('integration:claude',2); DELETE FROM agent_access_revocations",
  );
  assert.equal(db.prepare("SELECT generation FROM knowledge_access_epochs WHERE subject='integration:claude'").get()?.generation, 2);
});
function setup(t: TestContext, limits = DEFAULT_READ_LIMITS) {
  const temp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(temp, "ac-task-reads-"));
  const path = join(dir, "test.db"),
    workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const db = openDb(path);
  t.after(() => {
    db.close();
    const target = realpathSync.native(dir);
    assert.ok(target === dir && dirname(target) === temp && basename(target).startsWith("ac-task-reads-"));
    rmSync(target, { recursive: true, maxRetries: 3, retryDelay: 200 });
  });
  const p = new Projects(db).register(workspace);
  assert.ok(p.ok);
  const enrollment = randomUUID(),
    audience = randomUUID(),
    profile = sha("fixed synthetic profile");
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: p.root });
  const curation = new OwnerCuration(db, owner);
  let now = Date.now();
  const clock = () => now;
  const store = new ClaudeTaskReads(db, limits, clock);
  function submit(body: string, intakeCollection?: string) {
    const id = randomUUID();
    curation.change({ action: "submit", enrollment, id, item: id, predecessor: null, body, intakeCollection });
    return id;
  }
  function authorize(s = store, operations: ReadUnitGrant["operations"] = ["search", "read"]) {
    const view = s.view(enrollment);
    assert.ok(view.collection && view.epoch);
    const g: ReadUnitGrant = {
      unit: randomUUID(),
      enrollment,
      audience,
      profile,
      epoch: view.epoch,
      collection: view.collection.id,
      launchedAt: now,
      expiresAt: now + 2 * TASK_LIFETIME_MS,
      operations,
    };
    assert.equal(s.grant(g).expiresAt, now + TASK_LIFETIME_MS);
    return g;
  }
  return {
    path,
    db,
    workspace,
    root: p.root,
    enrollment,
    audience,
    profile,
    owner,
    curation,
    clock,
    advance: (ms: number) => {
      now += ms;
    },
    store,
    submit,
    authorize,
  };
}

test("owner configures a bounded named intake; ordinary submissions, corrections and retries cannot widen its audience", windows, (t) => {
  const f = setup(t);
  const { store, enrollment, profile, audience } = f;
  assert.deepEqual(store.view(enrollment), { profile: null, epoch: null, collection: null, units: [] });
  const legacy = f.submit("Synthetic legacy");
  const hidden = f.submit("Synthetic private");
  const config = { name: "Scoped evidence", audience, includeNew: true };
  const original = store.configure(enrollment, config, null).collection!;
  const before = store.view(enrollment, [legacy, hidden]);
  assert.deepEqual(before.collection?.classified, []);
  const current = store.classify(enrollment, original.id, [legacy], true).collection!;
  assert.throws(() => store.classify(enrollment, original.id, [hidden], true));
  assert.throws(() => store.classify(enrollment, current.id, [hidden, randomUUID()], true));
  assert.deepEqual(store.view(enrollment, [hidden]).collection!.classified, [], "atomic batch rejects unavailable item");
  store.setTrust(profile, null);
  const g = f.authorize();
  const search = (q: string) => store.search(g, q, randomUUID(), live);
  assert.deepEqual(search("private"), { authorizedEnrollment: enrollment, matches: [] });
  assert.equal(search("legacy")?.matches[0].revision, legacy);
  const explicit = f.submit("Synthetic owner-selected", current.id);
  f.submit("Synthetic normal intake");
  assert.deepEqual(search("normal"), { authorizedEnrollment: enrollment, matches: [] });
  assert.equal(search("owner-selected")?.matches[0].revision, explicit);
  const successor = randomUUID();
  const correction = {
    action: "correct",
    enrollment,
    item: explicit,
    id: successor,
    predecessor: explicit,
    body: "Updated test result",
    grounds: "New sample",
  };
  assert.equal(f.curation.read(enrollment, explicit).rows[0].sharedCollection, current.id);
  assert.throws(() => f.curation.change(correction), /audience changed/);
  f.curation.change({ ...correction, expectedCollection: current.id });
  assert.equal(store.read(g, explicit, sha("Synthetic owner-selected"), randomUUID(), live), null);
  assert.equal(store.read(g, successor, sha("Updated test result"), randomUUID(), live)?.source.quote, "Updated test result");
  assert.throws(() =>
    f.curation.change({ action: "submit", enrollment, id: hidden, item: hidden, predecessor: null, body: "Synthetic private", intakeCollection: current.id }),
  );
  assert.throws(() => store.grant({ ...g, enrollment: randomUUID() }));
  const narrowed = store.classify(enrollment, current.id, [explicit], false).collection!;
  assert.equal(store.search(g, "legacy", randomUUID(), live), null, "owner changed policy; old grant ended");
  f.curation.change({
    action: "submit",
    enrollment,
    item: explicit,
    id: explicit,
    predecessor: null,
    body: "Synthetic owner-selected",
    intakeCollection: current.id,
  });
  const replacement = f.authorize();
  assert.deepEqual(
    store.search(replacement, "Updated", randomUUID(), live),
    { authorizedEnrollment: enrollment, matches: [] },
    "stale submission cannot reclassify the corrected item",
  );
  const next = store.configure(enrollment, { ...config, audience: randomUUID() }, narrowed.id);
  assert.deepEqual(next.collection?.classified, [], "recipient change requires explicit selection");
});

test("trust opt-out, expiry, task revocation, restart and stale authorization never restore an old unit", windows, (t) => {
  const f = setup(t);
  const { store, enrollment, profile, audience } = f;
  store.configure(enrollment, { name: "Evidence", audience, includeNew: true }, null);
  const old = store.setTrust(profile, null).epoch!;
  const g = f.authorize();
  const revoked = f.authorize();
  assert.deepEqual(store.search(revoked, "x", randomUUID(), live), { authorizedEnrollment: enrollment, matches: [] });
  store.revoke(revoked.unit);
  assert.equal(store.search(revoked, "x", randomUUID(), live), null);
  assert.throws(() => store.grant(revoked));
  const stopped = store.setTrust(null, old);
  assert.equal(store.search(g, "a", randomUUID(), live), null);
  assert.throws(() => store.setTrust(profile, null), "old opt-in cannot replay");
  const resumed = store.setTrust(profile, stopped.epoch);
  assert.throws(() => store.grant({ ...g, unit: randomUUID() }), "old pending launch epoch");
  assert.throws(() => store.grant({ ...g, epoch: resumed.epoch! }));
  const fresh = f.authorize();
  assert.deepEqual(store.search(fresh, "x", randomUUID(), live), { authorizedEnrollment: enrollment, matches: [] });
  const second = openDb(f.path);
  try {
    const restarted = new ClaudeTaskReads(second, DEFAULT_READ_LIMITS, f.clock);
    assert.equal(restarted.view().profile, profile);
    assert.deepEqual(restarted.view().units, []);
    assert.equal(store.search(fresh, "x", randomUUID(), live), null, "stale engine instance");
    assert.equal(restarted.search(fresh, "x", randomUUID(), live), null);
    assert.throws(() => restarted.grant(fresh));
    const current = f.authorize(restarted);
    assert.deepEqual(restarted.search(current, "x", randomUUID(), live), { authorizedEnrollment: enrollment, matches: [] });
    f.advance(TASK_LIFETIME_MS);
    assert.equal(restarted.search(current, "x", randomUUID(), live), null);
    f.advance(-1);
    assert.equal(restarted.search(current, "x", randomUUID(), live), null, "observed expiry latches");
  } finally {
    second.close();
  }
});

test("effect-time and budget decisions are atomic, content-free and shared across units and enrollment lifetimes", windows, (t) => {
  const limits = { unit: { callsPerMinute: 10, items: 10, bytes: 4000 }, project: { callsPerMinute: 2, items: 2, bytes: 4000 } };
  const f = setup(t, limits);
  const { store, enrollment, audience, profile } = f;
  const c = store.configure(enrollment, { name: "Public synthetic", audience, includeNew: true }, null).collection!;
  const quote = "Synthetic violet bloom";
  const item = f.submit(quote, c.id);
  store.setTrust(profile, null);
  const g = f.authorize();
  const request = randomUUID();
  let checks = 0;
  assert.equal(
    store.search(g, "violet", request, () => ++checks === 1),
    null,
  );
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM knowledge_read_debits").get()?.n, 0);
  const result = store.search(g, "violet", request, live);
  assert.deepEqual(result, { authorizedEnrollment: enrollment, matches: [{ revision: item, digest: sha(quote) }] });
  assert.equal(f.db.prepare("SELECT bytes FROM knowledge_read_debits WHERE request=?").get(request)?.bytes, Buffer.byteLength(JSON.stringify(result), "utf8"));
  assert.deepEqual(store.search({ ...g }, "violet", request, live), result);
  assert.equal(store.search(g, "other", request, live), null, "key conflict");
  assert.equal(store.search(null, "violet", randomUUID(), live), null);
  assert.equal(store.search({ ...g, profile: sha("other") }, "violet", randomUUID(), live), null);
  const second = f.authorize();
  const readId = randomUUID();
  const read = store.read(second, item, sha(quote), readId, live);
  assert.equal(read?.authorizedEnrollment, enrollment);
  assert.equal(read?.source.quote, quote);
  assert.equal(f.db.prepare("SELECT bytes FROM knowledge_read_debits WHERE request=?").get(readId)?.bytes, Buffer.byteLength(JSON.stringify(read), "utf8"));
  assert.equal(store.read(second, item, sha(quote), randomUUID(), live), null);
  f.owner.change({ action: "withdraw", id: enrollment });
  assert.equal(store.search(g, "violet", request, live), null);
  const newer = randomUUID();
  f.owner.change({ action: "enroll", id: newer, root: f.root });
  const newerCollection = store.configure(newer, { name: "New", audience, includeNew: true }, null).collection!;
  const replacement = { ...g, enrollment: newer, collection: newerCollection.id, unit: randomUUID() };
  store.grant(replacement);
  assert.equal(store.search(replacement, "x", randomUUID(), live), null, "same project cannot reset budget via re-enrollment");
  const reopened = openDb(f.path);
  try {
    const restarted = new ClaudeTaskReads(reopened, limits, f.clock);
    const newUnit = { ...replacement, unit: randomUUID() };
    restarted.grant(newUnit);
    assert.equal(restarted.search(newUnit, "x", randomUUID(), live), null, "same project cannot reset budget via restart");
    const log = JSON.stringify(reopened.prepare("SELECT * FROM audit_log").all());
    const usage = JSON.stringify(reopened.prepare("SELECT * FROM knowledge_read_debits").all());
    for (const token of [quote, "violet", f.root]) {
      assert.ok(!log.includes(token));
      assert.ok(!usage.includes(token));
    }
    const outcomes = reopened
      .prepare("SELECT DISTINCT outcome FROM audit_log WHERE action='search'")
      .all()
      .map((r) => r.outcome);
    for (const name of ["admitted", "unavailable", "limited", "replayed", "conflict"]) assert.ok(outcomes.includes(name));
  } finally {
    reopened.close();
  }
});

test("a case-only unit is granted for its task but can use no memory operation", windows, (t) => {
  const f = setup(t);
  const { store, enrollment, profile, audience } = f;
  store.configure(enrollment, { name: "Evidence", audience, includeNew: true }, null);
  store.setTrust(profile, null);
  const text = "Case-only isolation record.";
  const revision = f.submit(text, store.view(enrollment).collection!.id);
  const reader = f.authorize();
  assert.equal(store.search(reader, "isolation", randomUUID(), live)?.matches.length, 1);
  const caseOnly = f.authorize(store, []);
  assert.ok(
    store.view(enrollment).units.some((u) => u.unit === caseOnly.unit),
    "The unit holds a valid task grant.",
  );
  assert.equal(store.search(caseOnly, "isolation", randomUUID(), live), null);
  assert.equal(store.read(caseOnly, revision, sha(text), randomUUID(), live), null);
  assert.equal(store.propose(caseOnly, { revision, digest: sha(text), start: 0, end: 4 }, randomUUID(), live), null);
  // A read-only unit still cannot propose.
  assert.equal(store.propose(reader, { revision, digest: sha(text), start: 0, end: 4 }, randomUUID(), live), null);
});
