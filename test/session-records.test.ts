import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { repeatedFinding, usefulFinding } from "../src/knowledge/contribution-checkpoints.ts";
import { EnrollmentError, KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { SessionRecords } from "../src/knowledge/session-records.ts";
import { Projects } from "../src/messaging/projects.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";

const windows = { skip: process.platform !== "win32" };
const sha = (body: string) => createHash("sha256").update(body).digest("hex");

function setup(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "ordinary-session-records-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    rmdirSync(folder);
  });
  const projects = new Projects(db);
  const registered = projects.register(folder);
  assert.ok(registered.ok);
  const enrollment = new KnowledgeEnrollment(db);
  const owner = new OwnerCuration(db, enrollment);
  const store = new SessionRecords(db, enrollment);
  const id = randomUUID();
  enrollment.change({ action: "enroll", id, root: registered.root });
  const submit = (body: string) => {
    const item = randomUUID();
    owner.change({ action: "submit", id: item, item, enrollment: id, predecessor: null, body });
    return item;
  };
  return { db, id, root: registered.root, projects, enrollment, owner, store, submit };
}

test("upgrading from v33 leaves private owner text and pilot shares outside ordinary session memory", (t) => {
  const db = openDb(
    ":memory:",
    MIGRATIONS.filter((m) => m.version <= 33),
  );
  t.after(() => db.close());
  const item = randomUUID(),
    enrollment = randomUUID();
  db.prepare("INSERT INTO knowledge_revisions(id,enrollment,item,body,observed_at) VALUES(?,?,?,?,1)").run(item, enrollment, item, "private");
  db.prepare("INSERT INTO knowledge_read_items(enrollment,item) VALUES(?,?)").run(enrollment, item);
  assert.ok(migrate(db).includes(34));
  assert.deepEqual(migrate(db), []);
  assert.equal(db.prepare("SELECT body FROM knowledge_revisions WHERE id=?").get(item)?.body, "private");
  assert.equal(db.prepare("SELECT item FROM knowledge_read_items").get()?.item, item);
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_session_records").get()?.n, 0);
});

test("owner-approved pins stay unchanged across private corrections and expire on explicit deletion", windows, (t) => {
  const { db, id, owner, store, submit } = setup(t);
  const body = "Violet original",
    item = submit(body),
    digest = sha(body),
    share = randomUUID();
  const privateItem = submit("unrelated violet");
  db.prepare("INSERT INTO knowledge_read_items(enrollment,item) VALUES(?,?)").run(id, privateItem);
  assert.deepEqual(store.page(id).rows, []);
  assert.throws(() => store.get(id, item, digest), EnrollmentError);
  assert.throws(() => store.share(id, item, sha("other"), share), EnrollmentError);
  assert.throws(() => store.share(randomUUID(), item, digest, share), EnrollmentError);
  store.share(id, item, digest, share);
  store.share(id, item, digest, share);
  assert.throws(() => store.share(id, privateItem, sha("unrelated violet"), share), EnrollmentError);
  const results = store.search(id, "violet");
  assert.equal(results.rows.length, 1);
  const first = store.get(id, item, digest);
  assert.equal(first.kind, "owner");
  assert.equal(first.verification, "unverified");
  assert.equal(first.grounds, null);
  assert.ok(!JSON.stringify([results, first]).includes(share));
  assert.equal(owner.read(id, item).rows[0].sharedWithSessions, true);
  const successor = randomUUID(),
    updated = "violet-private";
  owner.change({ action: "correct", id: successor, item, enrollment: id, predecessor: item, body: updated, grounds: "private correction reason" });
  assert.deepEqual(
    owner.read(id, item).rows.map((r) => r.sharedWithSessions),
    [false, true],
  );
  assert.deepEqual(store.search(id, "violet"), results);
  assert.deepEqual(store.get(id, item, digest), first);
  assert.throws(() => store.get(id, successor, sha(updated)), EnrollmentError);
  const replace = () => store.share(id, successor, sha(updated), randomUUID());
  assert.throws(replace, EnrollmentError);
  store.hide(id, item, digest, share);
  assert.throws(() => store.share(id, item, digest, share), EnrollmentError);
  assert.throws(() => store.share(id, item, digest, randomUUID()), EnrollmentError);
  replace();
  const corrected = store.get(id, successor, sha(updated));
  assert.equal(corrected.source, successor);
  assert.ok(!JSON.stringify(corrected).includes(item));
  assert.equal(corrected.body, updated);
  assert.equal(corrected.grounds, null);
  assert.equal(store.search(id, "violet").rows.length, 1);
  owner.change({ action: "delete", id: randomUUID(), item, enrollment: id, predecessor: successor });
  assert.throws(() => store.get(id, successor, sha(updated)), EnrollmentError);
  assert.deepEqual(store.page(id).rows, []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_session_records WHERE digest IS NOT NULL").get()?.n, 0);
});

test("a record's history says an earlier revision is shared on every page, until that share is removed", windows, (t) => {
  const { id, store, submit, owner } = setup(t);
  const item = submit("revision 1"),
    share = randomUUID();
  store.share(id, item, sha("revision 1"), share);
  // Its own share is the record's current state, not an earlier one.
  assert.equal(owner.history(id, item).hasEarlierShare, false);
  let latest = item;
  for (let n = 2; n <= 51; n++) {
    const next = randomUUID();
    owner.change({ action: "correct", id: next, item, enrollment: id, predecessor: latest, body: `revision ${n}`, grounds: "synthetic" });
    latest = next;
  }
  const recent = owner.history(id, item);
  assert.equal(recent.rows.length, 50);
  assert.ok(!recent.rows.some((r) => r.sharedWithSessions), "the shared revision is not on the first page");
  assert.equal(recent.hasEarlierShare, true);
  const older = owner.history(id, item, recent.next);
  assert.deepEqual(
    older.rows.map((r) => [r.id, r.sharedWithSessions]),
    [[item, true]],
  );
  assert.equal(older.hasEarlierShare, true);
  assert.throws(() => store.share(id, latest, sha("revision 51"), randomUUID()), EnrollmentError);
  store.hide(id, item, sha("revision 1"), share);
  assert.equal(owner.history(id, item).hasEarlierShare, false);
  assert.equal(owner.history(id, item, recent.next).hasEarlierShare, false);
  store.share(id, latest, sha("revision 51"), randomUUID());
  assert.equal(owner.history(id, item).hasEarlierShare, false);
  // Another record's share says nothing about this one.
  assert.equal(owner.history(id, submit("unrelated")).hasEarlierShare, false);
  assert.throws(() => owner.history(randomUUID(), item), EnrollmentError);
});

test("stale approval and dismissal cannot revive or revoke a replacement pin", windows, (t) => {
  const { id, store, submit, owner } = setup(t);
  const revision = submit("pin"),
    digest = sha("pin"),
    a = randomUUID(),
    b = randomUUID();
  store.share(id, revision, digest, a);
  store.hide(id, revision, digest, a);
  assert.throws(() => store.share(id, revision, digest, a), EnrollmentError);
  assert.equal(owner.read(id).rows[0].body, "pin");
  assert.equal(owner.read(id).rows[0].sharedWithSessions, false);
  store.share(id, revision, digest, b);
  assert.throws(() => store.hide(id, revision, digest, a), EnrollmentError);
  assert.equal(store.page(id).rows[0].shareId, b);
  assert.equal(store.get(id, revision, digest).body, "pin");
});

test("checkpoint comparison preserves changed conditions and evidence must describe an observation", () => {
  const body = "When the count is >= 3 the queue will accept the next new request.";
  const previous = [body];
  assert.equal(repeatedFinding(body.replace("will", "will also"), previous), true);
  for (const variant of [body.replace("will", "will not"), body.replace(">=", "<"), body.replace("3", "4")])
    assert.equal(repeatedFinding(variant, previous), false);
  const offset = "The synthetic parser accepts the next event only when the measured offset is ≤ 3 seconds.";
  const signed = "The synthetic parser accepts an offset of +3 seconds only when the UTC clock is ahead of the trigger.";
  assert.equal(repeatedFinding(offset.replace("≤", "≥"), [offset]), false);
  for (const sign of ["-", "−", ""]) assert.equal(repeatedFinding(signed.replace("+", sign), [signed]), false);
  assert.equal(repeatedFinding(signed.replace("+3", "+3.1"), [signed.replace("+3", "+3.2")]), false);
  assert.equal(repeatedFinding(signed.replace("+3", "＋３"), [signed]), true);
  assert.equal(usefulFinding(body, "Queue tests: all tests passed."), false);
  assert.equal(usefulFinding("The synthetic project has completed all scheduled checks successfully today.", "Build output: 44 tests passed."), false);
  assert.equal(usefulFinding(body, "Queue tests: one request accepted at the threshold."), true);
});

test("checkpoint comparison sees shared pins but cannot reveal private owner records or revive a dismissed request", windows, (t) => {
  const { store, id, submit } = setup(t);
  const body = "The synthetic queue cancels an outstanding timer on disconnect.";
  const grounds = "Queue rehearsal: disconnect left no outstanding timer.";
  const item = submit(body);
  const put = () => store.contribute(id, "test:one", "attempt", body, grounds, "discovery");
  const a = put();
  assert.ok("revision" in a, "unshared matching owner text must be invisible");
  store.hide(id, a.revision, a.digest, a.revision);
  assert.throws(put, EnrollmentError);
  store.share(id, item, sha(body), randomUUID());
  assert.deepEqual(store.contribute(id, "test:two", "other", body, grounds, "task"), { skipped: true });
  assert.equal(store.page(id).rows.length, 1);
});

test("contributions are unverified and isolated from curation and pilot collections, even after retries", windows, (t) => {
  const { db, id, store, owner } = setup(t);
  const author = "provider:alice",
    body = "polling is enabled",
    grounds = "specimen check 1";
  const request = randomUUID();
  const add = () => store.contribute(id, author, request, body, grounds);
  const ack = add();
  assert.deepEqual(Object.keys(ack).sort(), ["digest", "revision"]);
  assert.equal(ack.digest, sha(body));
  assert.deepEqual(add(), ack);
  assert.throws(() => store.contribute(id, author, request, body, "changed"), EnrollmentError);
  const second = store.contribute(id, "other:bob", request, body, grounds);
  assert.notEqual(ack.revision, second.revision);
  assert.deepEqual(owner.read(id).rows, []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_read_items").get()?.n, 0);
  const result = store.get(id, ack.revision, ack.digest);
  assert.equal(result.verification, "unverified");
  assert.equal(result.kind, "contribution");
  assert.equal(result.author, author);
  assert.equal(result.grounds, grounds);
  assert.equal(result.source, ack.revision);
  assert.equal(result.revision, ack.revision);
  assert.ok(result.observedAt > 0);
  assert.throws(() => store.get(id, ack.revision, sha("other")), EnrollmentError);
  assert.throws(() => store.get(randomUUID(), ack.revision, ack.digest), EnrollmentError);
  store.hide(id, ack.revision, ack.digest, ack.revision);
  assert.throws(add, EnrollmentError);
  assert.throws(() => store.get(id, ack.revision, ack.digest), EnrollmentError);
  assert.equal(store.search(id, "polling").rows.length, 1);
  const row = db.prepare("SELECT * FROM knowledge_session_records WHERE revision=?").get(ack.revision)!;
  for (const key of ["body", "digest", "grounds", "author", "observed_at"]) assert.equal(row[key], null);
  assert.ok(!JSON.stringify(row).includes(request));
});

test("search combines literal terms, paginates without exposing private cursors and clips only the preview", windows, (t) => {
  const { id, store, submit } = setup(t);
  const privateCursor = submit("foo_bar");
  for (let i = 0; i < 21; i++) store.contribute(id, "provider:alice", String(i), "天气 50% FOO_BAR " + i, "observed");
  const long = "🎨".repeat(250) + "天气 foo_bar 50%";
  const added = store.contribute(id, "provider:alice", "long", long, "details");
  store.contribute(id, "provider:alice", "extra", "fooXbar 50x 天气", "unrelated");
  const all = (before?: string | null) => store.search(id, "FOO_bar  天气 50% foo_bar", before);
  const first = all(),
    second = all(first.next),
    third = all(second.next);
  assert.deepEqual([first.rows.length, second.rows.length, third.rows.length], [10, 10, 2]);
  assert.equal(new Set([...first.rows, ...second.rows, ...third.rows].map((r) => r.revision)).size, 22);
  assert.equal(third.next, null);
  assert.equal(first.rows[0].excerpt, "🎨".repeat(240));
  assert.equal(first.rows[0].truncated, true);
  assert.equal("grounds" in first.rows[0], false);
  assert.equal("shareId" in first.rows[0], false);
  assert.equal(store.get(id, added.revision, added.digest).body, long);
  assert.throws(() => all(privateCursor), EnrollmentError);
  assert.throws(() => store.search(id, "other", first.next), EnrollmentError);
  const page = store.page(id);
  assert.equal(page.rows.length, 20);
  assert.equal(store.page(id, page.next).rows.length, 3);
  const pin = first.rows.at(-1)!;
  store.hide(id, pin.revision, pin.digest, pin.revision);
  assert.throws(() => all(first.next), EnrollmentError);
});

test("invalid bounds, malformed text, sensitive values and missing grounds are rejected", windows, (t) => {
  const { id, store } = setup(t);
  for (const query of ["", " ", "x".repeat(201), "a b c d e f g h i", "a\0b", "\udfff"]) assert.throws(() => store.search(id, query), EnrollmentError);
  for (const [body, grounds] of [
    ["", "observed"],
    ["x".repeat(4001), "ok"],
    ["a", " "],
    ["a", "g".repeat(501)],
    ["x\udfff", "b"],
    ["password=sampledata", "example"],
    ["example", "x\0y"],
  ]) {
    assert.throws(() => store.contribute(id, "provider:a", randomUUID(), body, grounds), EnrollmentError);
  }
  assert.equal(store.page(id).rows.length, 0);
});

for (const exit of ["withdraw", "forget"])
  test(exit + " closes the projection and retains agent-only projects for owner erasure", windows, (t) => {
    const { db, id, store, projects, root, enrollment } = setup(t);
    const scopeHash = sha("provider:a");
    db.prepare("INSERT INTO knowledge_session_scopes(session_hash,enrollment) VALUES (?,?)").run(scopeHash, id);
    const ack = store.contribute(id, "provider:a", "key", "sample", "basis");
    if (exit === "withdraw") enrollment.change({ action: "withdraw", id });
    else assert.ok(projects.unregister(root));
    assert.throws(() => store.get(id, ack.revision, ack.digest), EnrollmentError);
    assert.throws(() => store.contribute(id, "provider:a", "key", "sample", "basis"), EnrollmentError);
    assert.equal(enrollment.view().withdrawn[0]?.label, root);
    if (exit === "forget") assert.ok(projects.register(root).ok);
    const next = randomUUID();
    enrollment.change({ action: "enroll", id: next, root });
    assert.deepEqual(store.page(next).rows, []);
    assert.throws(() => store.get(next, ack.revision, ack.digest), EnrollmentError);
    assert.throws(() => enrollment.change({ action: "erase", id: next }), EnrollmentError);
    enrollment.change({ action: "erase", id });
    assert.equal(db.prepare("SELECT enrollment FROM knowledge_session_scopes WHERE session_hash=?").get(scopeHash)?.enrollment, id);
    assert.throws(() => db.prepare("INSERT INTO knowledge_session_scopes(session_hash,enrollment) VALUES (?,?)").run(scopeHash, next));
    assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_session_records").get()?.n, 0);
    assert.deepEqual(enrollment.view().withdrawn, []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='knowledge-erase' AND subject=?").get(id)?.n, 1);
  });
