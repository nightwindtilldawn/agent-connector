import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { createProposalFixture } from "../experiments/claude-qualification/structured-proposal.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { Projects } from "../src/messaging/projects.ts";

function setup(t: TestContext) {
  const temp = realpathSync.native(tmpdir());
  const workspace = mkdtempSync(join(temp, "ac-proposal-"));
  const { db, grants, propose } = createProposalFixture();
  t.after(() => {
    db.close();
    const target = realpathSync.native(workspace);
    assert.ok(target === workspace && dirname(target) === temp && basename(target).startsWith("ac-proposal-"));
    rmSync(target, { recursive: true, force: true });
  });
  const registered = new Projects(db).register(workspace);
  assert.ok(registered.ok);
  const enrollment = randomUUID();
  const revision = randomUUID();
  const body = "🌱 X"; // Three Unicode code points; offset 1 selects only whitespace.
  const digest = createHash("sha256").update(body).digest("hex");
  const owner = new KnowledgeEnrollment(db);
  const curation = new OwnerCuration(db, owner);
  owner.change({ action: "enroll", root: registered.root, id: enrollment });
  const seed = { action: "submit", enrollment, item: revision, id: revision, predecessor: null, body };
  curation.change(seed);
  const unit = randomUUID();
  const audience = randomUUID();
  const grant = { unit, audience, enrollment, revision, digest, expiresAt: Date.now() + 60000, operation: "propose" as const };
  const context = { unit, audience, workspace };
  const request = { kind: "observation", start: 0, end: 1, revision, digest, requestId: randomUUID() };
  return { temp, db, propose, grants, owner, curation, seed, context, grant, request };
}

test("synthetic structured proposals pin an exact source span, preserve candidate authority and share limits", { skip: process.platform !== "win32" }, (t) => {
  const { temp, db, propose, grants, curation, seed, context, grant, request } = setup(t);
  const { unit, enrollment, revision } = grant;
  const { body } = seed;
  const count = () => db.prepare("SELECT count(*) AS n FROM fixture_candidates").get()?.n;
  const journal = () => db.prepare("SELECT * FROM audit_log WHERE action='propose'").all();
  assert.equal(propose(context, request), null);
  grants.set(unit, { ...grant, operation: "read" });
  assert.equal(propose(context, request), null, "read permission alone");
  grants.set(unit, grant);
  assert.equal(propose(null, request), null);
  for (const wrong of [{ unit: randomUUID() }, { audience: randomUUID() }, { workspace: temp }]) assert.equal(propose({ ...context, ...wrong }, request), null);
  for (const wrong of [
    { revision: randomUUID() },
    { digest: "0".repeat(64) },
    { start: 1, end: 2 },
    { end: 4 },
    { end: 257 },
    { start: -1 },
    { end: 0 },
    { start: 0.5 },
    { kind: "verified" },
    { text: "synthetic extra field" },
    { unit: randomUUID() },
  ])
    assert.equal(propose(context, { ...request, ...wrong }), null);
  assert.equal(count(), 0);
  db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.throws(() => propose(context, request), /fixture failure/);
  assert.equal(count(), 0, "audit failure rolls back candidate and capacity together");
  db.exec("DROP TRIGGER reject_audit");
  const first = propose(context, request);
  assert.ok(first);
  assert.equal(first.status, "candidate");
  assert.ok(!JSON.stringify(first).includes(body));
  assert.deepEqual(propose({ ...context }, request), first, "retry by any admitted worker");
  assert.equal(propose(context, { ...request, end: 3 }), null, "reused key with another finding");
  assert.equal(count(), 1);
  assert.equal(journal().length, 1);
  assert.deepEqual(
    curation.read(enrollment).rows.map((r) => r.id),
    [revision],
    "ordinary proposal never becomes owner evidence",
  );
  const second = { ...request, start: 2, end: 3, requestId: randomUUID() };
  assert.ok(propose({ ...context }, second));
  assert.equal(propose(context, { ...request, requestId: randomUUID() }), null, "shared unit capacity");
  assert.deepEqual(propose(context, request), first, "retry consumes no extra capacity");

  const other = { ...context, unit: randomUUID() };
  grants.set(other.unit, { ...grant, unit: other.unit });
  const third = propose(other, request);
  assert.ok(third && third.id !== first.id, "independent units have separate request keys");
  assert.equal(propose(other, second), null, "project-wide capacity across units");
  assert.equal(count(), 3);
  assert.equal(journal().length, 3);
  const hidden = randomUUID();
  curation.change({ ...seed, id: hidden, item: hidden });
  assert.equal(propose(other, { ...request, revision: hidden }), null, "another revision with the same content remains inaccessible");
  assert.deepEqual(propose(other, request), third);
  grants.set(other.unit, { ...grant, unit: other.unit, expiresAt: Date.now() });
  assert.equal(propose(other, request), null, "expiry applies on replay");
  assert.deepEqual(propose(context, request), first);
  grants.delete(unit);
  assert.equal(propose(context, request), null, "withdrawal applies on replay");
  assert.equal(count(), 3);
});

test("structured proposal replays require current pinned sources and an active project enrollment", { skip: process.platform !== "win32" }, (t) => {
  const { propose, grants, owner, curation, context, grant, request, seed } = setup(t);
  const { unit, revision, enrollment } = grant;
  grants.set(unit, grant);
  const old = propose(context, request);
  assert.ok(old);
  assert.deepEqual(propose(context, request), old);
  const head = randomUUID();
  curation.change({ ...seed, action: "correct", predecessor: revision, id: head, grounds: "Synthetic revision" });
  assert.equal(propose(context, request), null);
  grants.set(unit, { ...grant, revision: head });
  assert.equal(propose(context, { ...request, revision: head }), null, "a fresh grant cannot replay a key against another revision");
  const revised = { ...request, requestId: randomUUID(), revision: head };
  const accepted = propose(context, revised);
  assert.ok(accepted);
  assert.deepEqual(propose(context, revised), accepted);
  owner.change({ action: "withdraw", id: enrollment });
  assert.equal(propose(context, revised), null);
});
