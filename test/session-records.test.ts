import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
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

test("retiring a shared source hides exactly its dependents across hops and re-sharing never revives them", windows, (t) => {
  const { store, id, submit } = setup(t);
  const pin = { revision: submit("Pilot decision"), digest: sha("Pilot decision") };
  const share = randomUUID();
  store.share(id, pin.revision, pin.digest, share);
  const first = store.contribute(id, "one", "a", "Derived plan", "pilot", { dependsOn: [pin] });
  const second = store.contribute(id, "two", "b", "Derived decision", "plan", { dependsOn: [first] });
  const other = store.contribute(id, "two", "c", "Separate decision", "independent");
  assert.equal(store.search(id).rows.length, 4);
  store.hide(id, pin.revision, pin.digest, share);
  assert.deepEqual(
    store.search(id).rows.map((r) => r.revision),
    [other.revision],
  );
  for (const record of [first, second]) assert.throws(() => store.get(id, record.revision, record.digest), EnrollmentError);
  assert.throws(() => store.search(id, undefined, first.revision), EnrollmentError);
  store.share(id, pin.revision, pin.digest, randomUUID());
  assert.deepEqual(
    store.search(id).rows.map((r) => r.revision),
    [pin.revision, other.revision],
  );
  assert.equal(store.page(id).rows.filter((r) => r.lifecycle === "stale").length, 2);
  const fresh = store.contribute(id, "one", "d", "Derived plan", "checked again", { dependsOn: [pin] });
  assert.deepEqual(store.get(id, fresh.revision, fresh.digest).dependsOn, [pin]);
});

test("private correction is invisible through links, explicit deletion invalidates the diamond and erase removes its edges", windows, (t) => {
  const { store, id, submit, db, owner, enrollment } = setup(t);
  const pin = { revision: submit("Pilot evidence"), digest: sha("Pilot evidence") };
  store.share(id, pin.revision, pin.digest, randomUUID());
  const left = store.contribute(id, "a", "1", "left", "fixture", { dependsOn: [pin] });
  const right = store.contribute(id, "b", "2", "right", "fixture", { dependsOn: [pin] });
  const top = store.contribute(id, "c", "3", "combined", "fixture", { dependsOn: [left, right] });
  const before = store.search(id, undefined, undefined, true);
  const successor = randomUUID();
  owner.change({
    action: "correct",
    id: successor,
    enrollment: id,
    item: pin.revision,
    predecessor: pin.revision,
    body: "still private",
    grounds: "new evidence",
  });
  assert.deepEqual(store.search(id, undefined, undefined, true), before);
  assert.deepEqual(store.get(id, top.revision, top.digest).dependsOn, [right, left]);
  assert.throws(
    () => store.contribute(id, "a", "4", "attempt", "fixture", { dependsOn: [{ revision: successor, digest: sha("still private") }] }),
    EnrollmentError,
  );
  assert.throws(() => store.contribute(id, "a", "5", "attempt", "fixture", { supersedes: pin }), EnrollmentError);
  owner.change({ action: "delete", id: randomUUID(), item: pin.revision, enrollment: id, predecessor: successor });
  assert.deepEqual(store.search(id).rows, []);
  assert.throws(() => store.contribute(id, "a", "6", "attempt", "fixture", { dependsOn: [top] }), EnrollmentError);
  assert.equal(db.prepare("SELECT count(*) n FROM knowledge_session_links").get()?.n, 4);
  enrollment.change({ action: "withdraw", id });
  enrollment.change({ action: "erase", id });
  assert.equal(db.prepare("SELECT count(*) n FROM knowledge_session_links").get()?.n, 0);
});

test("only the author may correct, disputes are advisory and a correction cannot cite its own now stale descendants", windows, (t) => {
  const { store, id, db } = setup(t);
  const old = store.contribute(id, "one", "1", "original", "sample");
  const child = store.contribute(id, "two", "2", "child", "sample", { dependsOn: [old] });
  const note = store.contribute(id, "three", "3", "conflict", "different sample", { disputes: old });
  const get = (ref: typeof old) => store.get(id, ref.revision, ref.digest);
  assert.deepEqual(get(old).disputes, [note]);
  assert.deepEqual(get(note).disputes, [old]);
  assert.deepEqual(
    store
      .search(id)
      .rows.filter((r) => r.disputed)
      .map((r) => r.revision),
    [note.revision, old.revision],
  );
  assert.throws(() => store.contribute(id, "other", "4", "change", "sample", { supersedes: old }), EnrollmentError);
  assert.throws(() => store.contribute(id, "one", "4", "change", "sample", { supersedes: old, dependsOn: [child] }), EnrollmentError);
  assert.throws(() => store.contribute(id, "one", "4", "change", "sample", { dependsOn: [old, old] }), EnrollmentError);
  assert.throws(() => store.contribute(id, "one", "4", "change", "sample", { dependsOn: [{ ...old, digest: child.digest }] }), EnrollmentError);
  assert.throws(() => db.prepare("INSERT INTO knowledge_session_links VALUES (?,1,2,'depends')").run(id), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO knowledge_session_links VALUES (?,3,2,'depends')").run(randomUUID()), /FOREIGN KEY/);
  const replace = () => store.contribute(id, "one", "4", "change", "rerun", { supersedes: old, dependsOn: [note] });
  const fixed = replace();
  assert.deepEqual(replace(), fixed);
  assert.throws(() => store.contribute(id, "one", "4", "change", "rerun", { dependsOn: [note] }), EnrollmentError);
  assert.throws(() => get(old), EnrollmentError);
  assert.throws(() => get(child), EnrollmentError);
  assert.equal(get(note).disputed, undefined);
  assert.ok(!JSON.stringify(get(note)).includes(old.revision));
  assert.deepEqual(get(fixed).dependsOn, [note]);
  assert.deepEqual(
    store.page(id).rows.map((r) => r.lifecycle),
    [undefined, undefined, "stale", "superseded"],
  );
  store.hide(id, fixed.revision, fixed.digest, fixed.revision);
  assert.throws(replace, EnrollmentError);
  assert.throws(() => get(old), EnrollmentError);
  assert.deepEqual(
    store.search(id).rows.map((r) => r.revision),
    [note.revision],
  );
});

test("compact search groups only identical contributions before paging, even after supersession", windows, (t) => {
  const { store, id } = setup(t);
  const source = store.contribute(id, "a", "1", "evidence", "sample");
  const other = store.contribute(id, "a", "2", "second", "sample");
  const body = "🟠".repeat(300) + " needle";
  const findings = [];
  for (let i = 0; i < 12; i++) findings.push(store.contribute(id, "a", "row" + i, body, "sample", { dependsOn: i % 2 ? [source, other] : [other, source] }));
  const latest = findings.at(-1)!;
  const author = store.contribute(id, "b", "3", body, "sample", { dependsOn: [source, other] });
  const grounds = store.contribute(id, "a", "4", body, "repeat", { dependsOn: [source, other] });
  const different = store.contribute(id, "a", "5", body, "sample", { dependsOn: [source] });
  const scan = () => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = store.search(id, "needle", cursor, true);
      assert.ok(Buffer.byteLength(JSON.stringify(page, null, 2)) <= 4096);
      for (const row of page.rows) {
        assert.ok(row.excerpt.includes("needle"));
        assert.ok(!ids.includes(row.revision));
        ids.push(row.revision);
      }
      cursor = page.next;
    } while (cursor);
    return ids;
  };
  assert.deepEqual(scan(), [different.revision, grounds.revision, author.revision, latest.revision]);
  store.contribute(id, "a", "6", "corrected", "rerun", { supersedes: latest });
  assert.deepEqual(scan(), [different.revision, grounds.revision, author.revision]);
  assert.equal(store.page(id).rows.length, 18);
});
