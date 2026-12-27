import assert from "node:assert/strict";
import { test } from "node:test";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { openDb } from "../src/db.ts";
import { WorkingState } from "../src/working-state.ts";
import { Workstreams } from "../src/workstreams.ts";
import { sessionStanding } from "../src/workstreams.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";

const project = "C:\\generated";
function setup() {
  const db = openDb(":memory:");
  const deps = {
    projects: { contactProject: (cwd: string) => (cwd === project ? { id: project, kind: "git" as const } : null) },
    sessions: sessionStanding(db, ledgerOwners(db)),
  };
  const streams = new Workstreams(db, deps);
  const tasks = new WorkingState(db);
  const task = (id: string, title: string, dependencies: string[] = []) =>
    tasks.create([{ id, title, dependencies, objective: "test", acceptance: ["test"], project }], 1)[0];
  const a = task("a", "Load search results");
  task("b", "Generate sitemap index");
  task("c", "Refresh sitemap index", ["b"]);
  const call = (action: string, fields: Record<string, unknown> = {}) => streams.apply({ action, expectedRevision: streams.snapshot().revision, ...fields });
  const w = call("create", { project, name: "Existing" }).workstream!;
  call("place-tasks", { tasks: [{ project, id: "a", createdAt: a.createdAt, expectedTaskRevision: 1 }], workstream: w });
  const claim = (id: string, subject: string, parent: string | null = null, live = false) => {
    const key = "test:" + id;
    db.prepare("INSERT INTO sessions(key,agent,session_id,cwd,updated_at,parent,classified) VALUES (?,'test',?,?,4,?,1)").run(key, id, project, parent);
    db.prepare(
      "INSERT INTO work_claims(id,task,project,session,integration,principal,trust,basis,state,progress,acquired_at,renewed_at) VALUES (?,?,?,?,'test','self','routing','owner-approved',?,'in_progress',2,2)",
    ).run(id, subject, project, key, live ? "active" : "released");
    db.prepare("INSERT INTO work_events(at,action,outcome,actor,task,revision,claim) VALUES (2,'claim','active','owner',?,1,?)").run(subject, id);
    return key;
  };
  const top = claim("one", "a"),
    other = claim("two", "b");
  claim("child", "b", top);
  claim("live", "c", null, true);
  const override = claim("owner", "a");
  call("place-sessions", { sessions: [override], target: { kind: "unassigned" } });
  const visible = [top, other, "test:child", "test:live", override];
  const suggest = () => call("suggest", { project, visible, preview: true }).draft!;
  return { db, deps, streams, tasks, call, w, top, other, suggest, claim, visible };
}
test("draft is owner invoked, read-only and grounded in eligible task revisions", () => {
  const { db, streams, w, call, suggest, top, other } = setup();
  const before = streams.snapshot(),
    d = suggest();
  assert.deepEqual(
    d.rows.map((r) => [r.session, r.target]),
    [
      [top, w],
      [other, "g0"],
    ],
  );
  assert.deepEqual(d.rows[0].children, ["test:child"]);
  assert.equal(d.groups[0].name, "sitemap index");
  assert.equal(d.protected, 3);
  assert.deepEqual(call("suggest", { project, visible: [top], preview: true }).draft!.rows, []);
  assert.deepEqual(before, streams.snapshot());
  assert.throws(() => call("suggest", { project }));
  db.prepare("UPDATE sessions SET cwd=NULL WHERE key=?").run(top);
  assert.equal(suggest().rows.length, 1);
  db.prepare("DELETE FROM work_task_history WHERE task='b'").run();
  assert.equal(suggest().rows.length, 0);
  db.close();
});
test("no truncated claims, pre-session claims or conflicting descendant project", () => {
  const { db, suggest, claim, top } = setup();
  const found = () => suggest().rows.some((r) => r.session === top);
  db.prepare("UPDATE sessions SET started_at=20 WHERE key=?").run(top);
  assert.equal(found(), false);
  db.prepare("UPDATE sessions SET started_at=1 WHERE key=?").run(top);
  db.prepare("UPDATE sessions SET cwd=NULL WHERE key='test:child'").run();
  assert.equal(found(), false);
  db.prepare("UPDATE sessions SET cwd=? WHERE key='test:child'").run(project);
  assert.ok(found());
  db.prepare(
    "INSERT INTO work_claims(id,task,project,session,integration,principal,trust,basis,state,progress,acquired_at,renewed_at) VALUES ('gone','outside','other','test:child','test','self','routing','owner-approved','active','in_progress',2,2)",
  ).run();
  assert.equal(found(), false);
  claim("3", "a");
  claim("4", "a");
  assert.equal(
    suggest().rows.some((r) => r.evidence.some((f) => f.task === "a")),
    false,
  );
  db.close();
});
function batchSetup() {
  const s = setup(),
    { streams, suggest, visible, top, other, w } = s;
  const plan = {
    action: "organize",
    project,
    visible,
    expectedRevision: streams.snapshot().revision,
    draft: suggest().id,
    creates: [{ ref: "g0", name: "New group" }],
    pins: [
      { session: top, target: w },
      { session: other, target: "g0" },
    ],
  };
  const preview = streams.apply({ ...plan, preview: true });
  assert.equal(preview.changed, false);
  assert.equal(streams.snapshot().revision, plan.expectedRevision);
  const apply = { ...plan, fingerprint: preview.fingerprint };
  return { ...s, plan, apply };
}
test("owner-confirmed grouping, same-revision replay, rollback and guarded undo", () => {
  const { db, streams, apply, visible, top, other } = batchSetup();
  const before = streams.snapshot();
  assert.throws(() => streams.apply({ ...apply, pins: [...apply.pins, { session: "test:child", target: "g0" }] }));
  assert.deepEqual(streams.snapshot(), before);
  const r = streams.apply(apply).groupReceipt!;
  assert.equal(r.streams.length, 1);
  assert.equal(r.pins[1].target, r.streams[0]);
  assert.equal(streams.snapshot().revision, before.revision + 1);
  assert.deepEqual(streams.apply(apply).groupReceipt, r);
  assert.throws(() => streams.apply({ ...apply, creates: [{ ref: "g0", name: "Another" }] }));
  const undo = { action: "undo-grouping", project, visible, receipt: r.id, unpin: [top, other], archive: r.streams, expectedRevision: r.revision };
  const fingerprint = streams.apply({ ...undo, preview: true }).fingerprint;
  const out = streams.apply({ ...undo, fingerprint });
  assert.equal(out.groupReceipt?.undoOf, r.id);
  assert.deepEqual(out.snapshot.sessions, before.sessions);
  assert.equal(out.snapshot.workstreams.find((w) => w.id === r.streams[0])?.state, "archived");
  assert.equal(streams.apply({ ...undo, fingerprint }).changed, false);
  assert.equal(streams.apply(apply).changed, false);
  assert.deepEqual(streams.snapshot(), out.snapshot);
  db.close();
});
test("old suppression still blocks suggestions and a pending decision prevents undo from archiving its destination", () => {
  const { db, streams, apply, visible, top, other, suggest } = batchSetup();
  db.prepare("INSERT INTO initiative_incarnations VALUES('old',?,1)").run(project);
  db.prepare("INSERT INTO initiative_suppression VALUES('old',?,1,1)").run(top);
  assert(!suggest().rows.some((row) => row.session === top));
  assert.throws(() => streams.apply(apply));
  db.exec("UPDATE initiative_suppression SET suppressed=0");
  const r = streams.apply(apply).groupReceipt!;
  db.exec("INSERT INTO initiative_intake VALUES('a','1','digest','receipt','old','propose','pending',1)");
  db.prepare("INSERT INTO initiative_proposals VALUES('receipt','old','test:gone','test','provider',1,'Label','label',?,'pending',1,?)").run(
    r.streams[0],
    r.revision,
  );
  const undo = {
    action: "undo-grouping",
    project,
    visible,
    receipt: r.id,
    unpin: [top, other],
    archive: r.streams,
    expectedRevision: r.revision,
    preview: true,
  };
  const before = streams.snapshot();
  assert.throws(() => streams.apply(undo), /still has associations/);
  assert.deepEqual(streams.snapshot(), before);
  // A later close releases direct archive. It cannot make a workstream untouched since the batch again.
  const close = { action: "resolve-earlier", decision: "close", receipt: "receipt", expectedRevision: r.revision };
  const fingerprint = streams.apply({ ...close, preview: true }).fingerprint;
  const { snapshot } = streams.apply({ ...close, fingerprint });
  assert.throws(() => streams.apply({ ...undo, expectedRevision: snapshot.revision }), /still has associations/);
  assert.deepEqual(streams.snapshot(), snapshot);
  assert.equal(streams.apply({ action: "archive", workstream: r.streams[0], expectedRevision: snapshot.revision }).changed, true);
  db.close();
});
test("fresh eligibility, atomic refusal and ABA even after a new preview", () => {
  const { db, streams, apply, call, visible, top, w } = batchSetup();
  const before = streams.snapshot();
  db.prepare("UPDATE sessions SET parent='test:new' WHERE key=?").run(top);
  assert.throws(() => streams.apply(apply));
  assert.equal(streams.snapshot().revision, before.revision);
  db.prepare("UPDATE sessions SET parent=NULL WHERE key=?").run(top);
  const r = streams.apply(apply).groupReceipt!;
  call("place-sessions", { sessions: [top], target: { kind: "automatic" } });
  call("place-sessions", { sessions: [top], target: { kind: "workstream", workstream: w } });
  assert.throws(() => call("undo-grouping", { project, visible, receipt: r.id, unpin: [top], archive: [], preview: true }), /choice changed/);
  db.close();
});
test("reject fabricated clusters and newly conflicting work on a child during undo", () => {
  const { db, streams, apply, visible, top, plan } = batchSetup();
  assert.throws(() => streams.apply({ ...plan, pins: [], creates: [{ ref: "g99", name: "Forged" }], preview: true }), /Unknown proposed/);
  const receipt = streams.apply(apply).groupReceipt!;
  const undo = { action: "undo-grouping", project, receipt: receipt.id, unpin: [top], archive: [], visible, expectedRevision: receipt.revision };
  const preview = streams.apply({ ...undo, preview: true });
  assert.equal(preview.effects?.placements[0].after, "Automatic · General");
  db.prepare(
    "INSERT INTO work_claims(id,task,project,session,integration,principal,trust,basis,state,progress,acquired_at,renewed_at) VALUES ('out','other','Q','test:child','test','self','routing','owner-approved','active','in_progress',2,2)",
  ).run();
  assert.throws(() => streams.apply({ ...undo, fingerprint: preview.fingerprint }), /branch/);
  assert.equal(streams.snapshot().revision, receipt.revision);
  db.close();
});

test("undo a subset now and the remaining eligible rows later", () => {
  const { db, streams, apply, visible, top, other, suggest } = batchSetup();
  const receipt = streams.apply(apply).groupReceipt!;
  function reverse(unpin: string[], archive: string[] = []) {
    const request = { action: "undo-grouping", project, visible, receipt: receipt.id, expectedRevision: streams.snapshot().revision, unpin, archive };
    const { fingerprint } = streams.apply({ ...request, preview: true });
    return streams.apply({ ...request, fingerprint });
  }
  reverse([top]);
  assert.deepEqual(
    suggest().recent?.[0].pins.map((p) => p.session),
    [other],
  );
  assert.throws(() => reverse([top]));
  reverse([other]);
  assert.deepEqual(suggest().recent?.[0].streams, receipt.streams);
  reverse([], receipt.streams);
  assert.deepEqual(suggest().recent, []);
  assert.throws(() => reverse([], receipt.streams));
  db.close();
});
test("verified checkout suggestion requires consistent evidence, a known start and separate W2 confirmation", () => {
  const { db, deps, visible, top, w } = setup();
  let since = 1,
    identity = "test";
  const checkouts = { verify: () => ({ project, root: project, since, identity }), inside: () => true };
  const streams = new Workstreams(db, { ...deps, checkouts, clock: () => 5 });
  const read = (keys: string[]) =>
    streams.apply({ action: "suggest", expectedRevision: streams.snapshot().revision, preview: true, project, visible: keys }).draft!.checkouts;
  streams.observe("all");
  assert.deepEqual(read(visible), []);
  db.exec("UPDATE sessions SET started_at=1");
  streams.observe("all");
  assert.equal(read(visible)?.[0]?.target, null);
  const keys = [top, "test:child"];
  assert.deepEqual(read(keys), [{ root: project, target: w, sessions: [top] }]);
  const before = streams.snapshot();
  const detail = streams.apply({ action: "bind", path: project, workstream: w, preview: true, expectedRevision: before.revision });
  assert.ok(detail.fingerprint);
  assert.deepEqual(streams.snapshot(), before);
  identity = "replacement";
  assert.deepEqual(read(keys), []);
  identity = "test";
  assert.throws(() => streams.apply({ action: "bind", path: project, workstream: w, expectedRevision: before.revision, fingerprint: detail.fingerprint }));
  assert.deepEqual(read(keys), []);
  since = 2;
  assert.deepEqual(read(keys), []);
  db.close();
});
test("schema 31 rolls back cleanly and preserves the existing workstream revision", () => {
  const earlier = MIGRATIONS.filter((m) => m.version <= 30);
  const next = MIGRATIONS.find((m) => m.version === 31)!;
  const db = openDb(":memory:", earlier);
  db.exec("UPDATE workstream_revision SET revision=revision+1");
  assert.throws(
    () =>
      migrate(db, [
        ...earlier,
        {
          ...next,
          up(db) {
            next.up(db);
            throw Error("interrupt");
          },
        },
      ]),
    /interrupt/,
  );
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='workstream_batches'").get(), undefined);
  assert.deepEqual(migrate(db, [...earlier, next]), [31]);
  assert.deepEqual(migrate(db, [...earlier, next]), []);
  assert.throws(() => migrate(db, earlier), /newer than this Agent Connector/);
  assert.equal(db.prepare("SELECT revision FROM workstream_revision").get()?.revision, 1);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.close();
});
test("large project limits the owner preview and discloses overflow without writing", () => {
  const { db, streams, tasks, visible, claim, suggest } = setup();
  for (let i = 0; i < 215; i++) {
    const id = "topic" + i;
    tasks.create([{ id, title: "Synthetic work " + i, dependencies: [], objective: "Fixture", acceptance: ["Read"], project }], 1);
    visible.push(claim("session" + i, id));
  }
  const before = streams.snapshot();
  const draft = suggest();
  assert.equal(draft.rows.length, 200);
  assert.equal(draft.overflow, 17);
  assert.equal(new Set(draft.rows.map((r) => r.session)).size, 200);
  assert.deepEqual(streams.snapshot(), before);
  db.close();
});
