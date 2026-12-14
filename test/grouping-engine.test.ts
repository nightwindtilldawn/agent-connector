import assert from "node:assert/strict";
import { test } from "node:test";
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
  return { db, streams, tasks, call, w, top, other, suggest, claim };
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
