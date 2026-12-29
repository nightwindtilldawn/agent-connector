// Workbench workstreams, increment W1 (docs/workbench-workstreams-and-board-transition.md): the ledger and the
// owner's interface. Everything here is synthetic: temporary ledgers, made-up projects, tasks and sessions.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { after, test } from "node:test";
import type { Db } from "../src/db.ts";
import { freshLedger } from "./ledger.ts";
import { APP_BEARER, serveWorkbench } from "./workbench-client.ts";

// The integrations look for agents' own folders: give them empty ones, never this machine's.
const home = mkdtempSync(join(tmpdir(), "ac-workstreams-"));
for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "GROK_BOT_DIR", "DSH_HOME", "AGENT_CONNECTOR_DATA"]) process.env[name] = join(home, name);
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1"; // never start the real Codex
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { MIGRATIONS, migrate } = await import("../src/migrations.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { readServerFile } = await import("../src/server-file.ts");
const { ledgerOwners } = await import("../src/session-hierarchy.ts");
const { WorkingState } = await import("../src/working-state.ts");
const { sessionStanding, WORKSTREAM_LIMITS, WorkstreamError, Workstreams } = await import("../src/workstreams.ts");

const P = "C:\\work\\alpha";
const Q = "C:\\work\\beta";
/** A folder inside P: strict resolution places it in P, so it is not a project id itself. */
const INSIDE = "C:\\work\\alpha\\packages\\core";
/** A folder that no longer resolves. */
const GONE = "C:\\work\\removed";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OWN = ["workstream_revision", "workstreams", "workstream_task_placements", "workstream_session_choices"];
const TABLES = "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name";
const ref = (id: string) => ({ id, kind: "git" as const });

/** The code of the refusal an action gets. Fails when it is applied. */
function refusal(streams: { apply(action: unknown): unknown }, action: unknown): string {
  try {
    streams.apply(action);
  } catch (error) {
    if (error instanceof WorkstreamError) return error.code;
    throw error;
  }
  return assert.fail("the action was not refused");
}

/** Every row outside the organization's own tables and the audit log, which records each owner act. */
function everythingElse(db: Db): string {
  const tables = db.prepare(TABLES).all() as Array<{ name: string }>;
  const others = tables.filter(({ name }) => !name.startsWith("workstream") && name !== "audit_log");
  return JSON.stringify(others.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all()]));
}

function setup() {
  const file = join(mkdtempSync(join(home, "ledger-")), "ledger.db");
  const db = freshLedger(file);
  let now = 1_000;
  let changes = 0;
  /** Each runs once: when a change is announced, and after a request is checked on its own, before its transaction. */
  const hooks: { onChange?: () => void; beforeWrite?: () => void } = {};
  const once = (name: "onChange" | "beforeWrite") => {
    const hook = hooks[name];
    hooks[name] = undefined;
    hook?.();
  };
  const deps = {
    projects: { contactProject: (folder: string) => (folder === P || folder === Q ? ref(folder) : folder === INSIDE ? ref(P) : null) },
    sessions: sessionStanding(db, ledgerOwners(db, [{ id: "codex", reportsOwnership: true }])),
    onChange: () => {
      changes++;
      once("onChange");
    },
    clock: () => {
      once("beforeWrite");
      return ++now;
    },
  };
  const streams = new Workstreams(db, deps);
  const tasks = new WorkingState(db);
  const revision = () => streams.snapshot().revision;
  const stored = () => JSON.stringify([changes, ...OWN.map((name) => db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all())]);
  /** Applies an action against the revision the ledger is at now. */
  const act = (action: string, fields: Record<string, unknown> = {}) => streams.apply({ action, expectedRevision: revision(), ...fields });
  /** The code an action is refused with, against the ledger's revision unless one is given. It writes and announces nothing. */
  const refuse = (action: string, fields: Record<string, unknown> = {}, expectedRevision = revision()) => {
    const before = stored();
    const code = refusal(streams, { action, expectedRevision, ...fields });
    assert.equal(stored(), before, `${action}: a refusal writes nothing`);
    return code;
  };
  const create = (project: string | null, name: string) => act("create", { project, name }).workstream as string;
  const session = (key: string, parent: string | null = null, classified = 1) => {
    const at = key.indexOf(":");
    const insert = db.prepare("INSERT INTO sessions(key, agent, session_id, updated_at, parent, classified) VALUES (?, ?, ?, 1, ?, ?)");
    insert.run(key, key.slice(0, at), key.slice(at + 1), parent, classified);
  };
  const task = (id: string, project: string | null) => {
    const [made] = tasks.create([{ id, title: `Task ${id}`, objective: "Do it.", acceptance: ["It works."], project }], ++now);
    return { project, id, createdAt: made.createdAt, expectedTaskRevision: made.revision };
  };
  /** A task as the board shows it now: its placement key, and the revision a write prepared now names. */
  const subject = (id: string) => {
    const { project, createdAt, revision: expectedTaskRevision } = tasks.task(id)!;
    return { project, id, createdAt, expectedTaskRevision };
  };
  /** The owner edits a task's project, as the task form does. */
  const retarget = (id: string, project: string | null) => {
    const { schema: _schema, revision: at, createdAt: _created, updatedAt: _updated, ...record } = tasks.task(id)!;
    tasks.update({ ...record, project }, at, ++now);
  };
  const listed = (project: string, state = "active") => {
    const all = streams.snapshot().workstreams.filter((w) => w.project === project && w.state === state);
    return all.map((w) => [w.id, w.name, w.position]);
  };
  const tasksNow = () => streams.snapshot().tasks.map((t) => [t.task, t.workstream, t.milestone, t.applies]);
  const sessionsNow = () => streams.snapshot().sessions.map((c) => [c.session, Object.values(c.target).join(" "), c.applies]);
  const rows = (table: string) => JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all());
  const count = (table: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
  return {
    file,
    db,
    deps,
    hooks,
    streams,
    revision,
    act,
    refuse,
    create,
    session,
    task,
    subject,
    retarget,
    listed,
    tasksNow,
    sessionsNow,
    rows,
    count,
    changes: () => changes,
    done: () => db.close(),
  };
}

test("Activity pins same-millisecond edits and entry summaries to saved revisions, including archive and project round trips", () => {
  const s = setup();
  try {
    const a = s.create(P, "First"),
      b = s.create(P, "Second");
    const streams = new Workstreams(s.db, { ...s.deps, clock: () => 2000 });
    const tasks = new WorkingState(s.db);
    const fields = { id: "sample", title: "Original", objective: "private objective", acceptance: ["OK"], project: P };
    tasks.create([fields], 1000);
    const place = (workstream: string) => streams.apply({ action: "place-tasks", expectedRevision: s.revision(), workstream, tasks: [s.subject("sample")] });
    place(a);
    tasks.update({ ...fields, status: "blocked", blocker: "private blocker" }, 1, 2000);
    place(b);
    tasks.update({ ...fields, title: "Finished", status: "done", evidence: [{ label: "check", ref: "private link" }] }, 2, 2000);
    place(a);
    const rows = (id: string | null, kind = "All") => streams.activity(P, id, kind, null)!.rows;
    assert.deepEqual(
      rows(a, "Tasks").map((e) => [e.text, e.title, e.revision]),
      [["Blocked task", "Original", 2]],
    );
    assert.deepEqual(
      rows(b, "Tasks").map((e) => e.text),
      ["Marked done"],
    );
    assert.deepEqual(
      rows(a, "Coordination").map((e) => e.text),
      ["Added as done", "Moved task out", "Added as open"],
    );
    assert.deepEqual(
      rows(null, "Tasks").map((e) => e.text),
      ["Created task · open"],
    );
    assert.equal(JSON.stringify([...rows(a), ...rows(b)]).includes("private"), false);
    assert.deepEqual(
      rows(a).map((r) => r.text),
      ["Added as done", "Moved task out", "Blocked task", "Added as open"],
    );
    assert.deepEqual(
      rows(b).map((r) => r.text),
      ["Moved task out", "Marked done", "Added as blocked"],
    );
    place(b);
    place(a);
    tasks.update({ ...fields, project: Q }, 3, 2001);
    tasks.update(fields, 4, 2002);
    tasks.update({ ...fields, title: "Later" }, 5, 2003);
    assert.equal(rows(a, "Tasks").length, 1);
    assert.deepEqual(
      rows(null, "Tasks").map((e) => e.revision),
      [6, 5, 1],
    );
    const before = rows(a);
    s.act("archive", { workstream: a });
    assert.deepEqual(rows(a), before);
    s.act("restore", { workstream: a });
    assert.deepEqual(rows(a), before);
    assert.equal(streams.activity(Q, a, "Tasks", null), null);
    s.db.exec("DELETE FROM work_tasks WHERE id='sample'");
    tasks.create([fields], 1000);
    assert.deepEqual(rows(a), []);
    assert.deepEqual(rows(b), []);
    s.db.exec("DELETE FROM work_tasks WHERE id='sample'");
    tasks.create([fields], 3000);
    assert.deepEqual(rows(a), []);
    assert.deepEqual(rows(b), []);
  } finally {
    s.done();
  }
});

test("Activity excludes refused, repeated and ambiguous events, preserving the original actor and proposal", () => {
  const s = setup();
  try {
    const a = s.create(P, "First"),
      b = s.create(P, "Second");
    const task = s.task("test", P);
    s.act("place-tasks", { tasks: [task], workstream: a });
    const at = Number(s.db.prepare("SELECT at FROM workstream_task_placements").get()?.at);
    const insert = s.db.prepare("INSERT INTO work_events(at,action,outcome,actor,task,revision,proposal,review) VALUES(?,?,?,?,'test',1,'p','v')");
    const actor = JSON.stringify({ kind: "session", session: "claude:reviewer" });
    for (const [action, result] of [
      ["claim", "existing"],
      ["review-take", "refused"],
      ["review-verdict", "approved"],
      ["review-verdict", "unexpected"],
      ["report", "note"],
    ])
      insert.run(at + 1, action, result, actor);
    insert.run(at, "review-take", "active", actor);
    s.deps.clock();
    s.act("place-tasks", { tasks: [task], workstream: b });
    const list = (id: string | null, kind = "Reviews") => s.streams.activity(P, id, kind, null)!.rows;
    assert.deepEqual(
      list(a).map((r) => [r.text, r.actor, r.proposal, r.review, r.revision]),
      [["Review · approved", "claude:reviewer", "p", "v", 1]],
    );
    assert.deepEqual(list(b), []);
    assert.deepEqual(list(null), []);
    assert.deepEqual(list(a, "Tasks"), []);
    const key = "claude:reviewer";
    s.session(key);
    for (const target of [{ kind: "workstream", workstream: a }, { kind: "workstream", workstream: b }, { kind: "automatic" }])
      s.act("place-sessions", { sessions: [key], target });
    assert.deepEqual(
      list(b, "Coordination")
        .filter((r) => r.session === key)
        .map((r) => r.text),
      ["Cleared session override", "Placed session"],
    );
  } finally {
    s.done();
  }
});

test("Activity pages a tied batch deterministically across appends and invalidates an older page after deletion", () => {
  const s = setup();
  try {
    const tasks = new WorkingState(s.db);
    for (let i = 0; i < 80; i++) tasks.create([{ id: "t" + i, title: "T", objective: "Do", acceptance: ["OK"], project: P }], 1500);
    const read = (before: string | null) => s.streams.activity(P, null, "Tasks", before)!;
    const first = read(null),
      rest = read(first.next);
    assert.equal(first.rows.length, 75);
    assert.equal(rest.rows.length, 5);
    assert.equal(rest.next, null);
    assert.equal(new Set([...first.rows, ...rest.rows].map((e) => e.id)).size, 80);
    assert.deepEqual(read(null), first);
    assert.equal(read("malformed"), null);
    s.task("other", P);
    s.db.exec(`INSERT INTO work_events(at,action,outcome,actor,task,revision) VALUES(1500,'claim','active','{"kind":"owner"}','t0',1)`);
    assert.equal(read(null).rows[0].text, "Approved claim");
    assert.deepEqual(read(first.next), rest);
    assert.deepEqual(s.streams.activity(P, null, "All", first.next), { stale: true, rows: [], next: null });
    s.db.exec("DELETE FROM work_tasks WHERE id='t0'");
    assert.deepEqual(read(first.next), { stale: true, rows: [], next: null });
  } finally {
    s.done();
  }
});

test("Activity pages a move and its observed edit in revision order through a tied page boundary", () => {
  const s = setup();
  try {
    const t = new WorkingState(s.db);
    const a = s.create(P, "A");
    const fields = { id: "single", title: "Start", objective: "Test", acceptance: ["OK"], project: P };
    t.create([fields], 1000);
    const streams = new Workstreams(s.db, { ...s.deps, clock: () => 2000 });
    const move = () => streams.apply({ action: "place-tasks", expectedRevision: s.revision(), workstream: a, tasks: [s.subject("single")] });
    move();
    for (let i = 1; i < 76; i++) t.update({ ...fields, title: "Edit " + i }, i, 2000);
    s.session("claude:terminal");
    streams.apply({ action: "place-sessions", expectedRevision: s.revision(), sessions: ["claude:terminal"], target: { kind: "workstream", workstream: a } });
    const first = streams.activity(P, a, "All", null)!;
    assert.equal(first.rows[74].revision, 2);
    assert.equal(first.rows[74].text, "Edited task");
    assert.ok(first.next);
    const more = streams.activity(P, a, "All", first.next)!;
    assert.deepEqual(
      more.rows.map((e) => [e.text, e.revision]),
      [
        ["Added as open", 1],
        ["Placed session", null],
      ],
    );
    assert.equal(more.next, null);
  } finally {
    s.done();
  }
});

// ---- the ledger ----

test("migration 28 follows 27: ledgers at 26 and 27 upgrade with their records as they were, and an interrupted upgrade changes nothing", () => {
  const through = (version: number) => MIGRATIONS.filter((m) => m.version <= version);
  const versions = MIGRATIONS.map((m) => m.version);
  assert.equal(versions[versions.indexOf(28) - 1], 27);
  const adds = MIGRATIONS.find((m) => m.version === 28)!;
  const interrupted = {
    ...adds,
    up(db: Db) {
      adds.up(db);
      throw new Error("test interruption");
    },
  };
  const schema = (db: Db) => db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  const earlier = ["sessions", "work_tasks", "work_task_history", "agent_pair_approvals", "audit_log"];
  const kept = (db: Db) => JSON.stringify(earlier.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()]));
  const fresh = openDb(":memory:", through(28));
  try {
    for (const version of [26, 27]) {
      const db = openDb(":memory:", through(version));
      try {
        db.exec(`
          INSERT INTO sessions(key, agent, session_id, updated_at) VALUES ('claude:one', 'claude', 'one', 1);
          INSERT INTO work_tasks VALUES ('task', 'task/2', '{"project":"alpha"}', 2, 1, 2);
          INSERT INTO work_task_history VALUES ('task', 1, 1, 'task/2', '{"project":null}');
          INSERT INTO agent_pair_approvals VALUES ('a:1', 'b:2', 1);
        `);
        const before = kept(db);
        assert.deepEqual(migrate(db, through(27)), version === 26 ? [27] : []);
        assert.throws(() => migrate(db, [interrupted]), /test interruption/);
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 27);
        assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE 'workstream%'").get()?.n, 0);
        assert.deepEqual(migrate(db, through(28)), [28]);
        assert.deepEqual(migrate(db, through(28)), []);
        assert.throws(() => migrate(db, through(27)), /newer than this Agent Connector/);
        assert.equal(kept(db), before);
        assert.deepEqual(schema(db), schema(fresh));
        assert.equal(db.prepare("SELECT revision FROM workstream_revision").get()?.revision, 0);
        assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
        // That was schema 28 exactly. The store reads the schema this Agent Connector writes, so the ledger goes
        // the rest of the way before it is used. The upgraded ledger keeps an organization.
        assert.ok(migrate(db).includes(29));
        const streams = new Workstreams(db, { projects: { contactProject: () => null }, sessions: () => "unknown" });
        assert.equal(streams.apply({ action: "create", project: null, name: "After the upgrade", expectedRevision: 0 }).changed, true);
        assert.equal(streams.snapshot().revision, 1);
      } finally {
        db.close();
      }
    }
  } finally {
    fresh.close();
  }
});

test("storage refuses what the store never does, organizing changes nothing else, and each act is recorded without the owner's words", () => {
  const s = setup();
  try {
    const t = s.task("t1", P);
    s.session("claude:one");
    const before = everythingElse(s.db);
    const a = s.create(P, "Quiet launch");
    const b = s.create(P, "Second");
    s.act("rename", { workstream: b, name: "Renamed quietly" });
    s.act("reorder", { project: P, order: [b, a] });
    s.act("place-tasks", { tasks: [t], workstream: a, milestone: "Private milestone" });
    s.act("place-sessions", { sessions: ["claude:one"], target: { kind: "workstream", workstream: a } });
    s.act("archive", { workstream: b });
    s.act("restore", { workstream: b });
    // No task, session, claim, role, grant, message or billing record changed.
    assert.equal(everythingElse(s.db), before);
    const audit = s.db.prepare("SELECT actor, action, subject, outcome, reason FROM audit_log WHERE action LIKE 'workstream-%' ORDER BY id").all();
    assert.equal(audit.length, 8);
    assert.ok(audit.every((r) => r.actor === '{"kind":"user"}'));
    assert.doesNotMatch(JSON.stringify(audit), /quiet|private/i);

    const sql = (text: string) => () => s.db.exec(text);
    assert.throws(sql("UPDATE workstream_revision SET revision = revision + 2"), /only moves to the next/);
    assert.throws(sql("UPDATE workstream_revision SET revision = revision - 1"), /only moves to the next/);
    assert.throws(sql("DELETE FROM workstream_revision"), /is kept/);
    assert.throws(sql("DELETE FROM workstreams"), /never deleted/);
    assert.throws(sql("UPDATE workstreams SET project = ''"), /never change/);
    assert.throws(sql("UPDATE workstreams SET name = 'Same'"), /UNIQUE/);
    assert.throws(sql("UPDATE workstreams SET position = 1"), /UNIQUE/);
    assert.throws(sql("UPDATE workstream_task_placements SET workstream = NULL"), /never changes/);
    assert.throws(sql("DELETE FROM workstream_task_placements"), /is kept/);
    assert.throws(sql("UPDATE workstream_session_choices SET target = 'automatic'"), /never changes/);
    assert.throws(sql("DELETE FROM workstream_session_choices"), /is kept/);
    // A placement outside the task's project, or into an archived workstream, by any write.
    const elsewhere = s.create(Q, "Elsewhere");
    const place = "INSERT INTO workstream_task_placements(project, task, task_created_at, task_revision, workstream, revision, at)";
    const choose = "INSERT INTO workstream_session_choices(session, target, workstream, revision, at)";
    assert.throws(sql(`${place} VALUES ('${P}', 't1', 1, 1, '${elsewhere}', 9, 9)`), /own project/);
    s.act("archive", { workstream: a });
    assert.throws(sql(`${place} VALUES ('${P}', 't1', 1, 1, '${a}', 9, 9)`), /active workstream/);
    assert.throws(sql(`${choose} VALUES ('claude:one', 'workstream', '${a}', 9, 9)`), /active workstream/);
  } finally {
    s.done();
  }
});

// ---- workstreams ----

test("workstreams are made empty, in a project or with none, and keep their ids through a rename and a reorder", () => {
  const s = setup();
  try {
    const empty = { schema: "workstreams/1", revision: 0, workstreams: [], tasks: [], sessions: [], bindings: [], matches: [], suggestions: [] };
    assert.deepEqual(s.streams.snapshot(), empty);
    const a = s.create(P, "  Checkout  ");
    const b = s.create(P, "Billing");
    const c = s.create(P, "Search");
    // The same name in another project, and among work with no project, is another workstream.
    const loose = s.create(null, "Checkout");
    const other = s.create(Q, "Checkout");
    assert.match(a, UUID);
    assert.equal(new Set([a, b, c, loose, other]).size, 5);
    assert.deepEqual(s.listed(P), [
      [a, "Checkout", 1],
      [b, "Billing", 2],
      [c, "Search", 3],
    ]);
    assert.deepEqual(s.listed(""), [[loose, "Checkout", 1]]);
    assert.deepEqual(s.listed(Q), [[other, "Checkout", 1]]);
    assert.deepEqual([s.revision(), s.changes()], [5, 5]);

    // An active name is taken in its own project only. Names are one bounded line.
    assert.equal(s.refuse("create", { project: P, name: "Checkout" }), "name-taken");
    assert.equal(s.refuse("rename", { workstream: b, name: "Search" }), "name-taken");
    for (const name of ["", "   ", "two\nlines", "x".repeat(81), 7, null]) assert.equal(s.refuse("create", { project: P, name }), "invalid");
    // A real project is exactly one the engine places folders in now: not a folder inside one, nor one that is gone.
    for (const project of [INSIDE, GONE]) assert.equal(s.refuse("create", { project, name: "New" }), "unknown-project");
    for (const project of ["  ", 7, undefined]) assert.equal(s.refuse("create", { project, name: "New" }), "invalid");
    // Text that isn't well-formed Unicode names nothing: storage would rewrite it into another id.
    assert.equal(s.refuse("create", { project: `${P}\ud800`, name: "New" }), "invalid");
    assert.equal(s.refuse("create", { project: P, name: "Broken \ud83d name" }), "invalid");
    assert.equal(s.refuse("rename", { workstream: `${a}\udfff`, name: "New" }), "invalid");
    assert.equal(s.refuse("reorder", { project: P, order: [a, b, `${c}\ud800`] }), "invalid");
    assert.equal(s.refuse("rename", { workstream: randomUUID(), name: "New" }), "unknown-workstream");
    assert.equal(s.refuse("delete", { workstream: a }), "invalid");
    assert.equal(s.refuse("archive", { workstream: a, name: "New" }), "invalid");
    assert.equal(s.refuse("archive", { workstream: a }, -1), "invalid");

    // A rename keeps the id, and frees the name for a workstream of its own.
    assert.equal(s.act("rename", { workstream: b, name: "Payments" }).changed, true);
    const billing = s.create(P, "Billing");
    assert.notEqual(billing, b);
    assert.equal(s.act("reorder", { project: P, order: [billing, c, a, b] }).changed, true);
    assert.deepEqual(s.listed(P), [
      [billing, "Billing", 1],
      [c, "Search", 2],
      [a, "Checkout", 3],
      [b, "Payments", 4],
    ]);
    // An order that leaves one out, names another project's, or names one twice is refused whole.
    assert.equal(s.refuse("reorder", { project: P, order: [a, b, c] }), "order-mismatch");
    assert.equal(s.refuse("reorder", { project: P, order: [a, b, c, other] }), "order-mismatch");
    assert.equal(s.refuse("reorder", { project: P, order: [a, a, b, c] }), "invalid");
  } finally {
    s.done();
  }
});

test("an archived workstream keeps its id, position and associations; a restore finds a free position and never takes a name", () => {
  const s = setup();
  try {
    const [a, b] = [s.create(P, "Alpha"), s.create(P, "Beta")];
    const [t1, t2] = [s.task("t1", P), s.task("t2", P)];
    for (const key of ["claude:one", "claude:two"]) s.session(key);
    const inA = { kind: "workstream", workstream: a };
    s.act("place-tasks", { tasks: [t1], workstream: a, milestone: "First" });
    s.act("place-sessions", { sessions: ["claude:one"], target: inA });
    const associations = [s.tasksNow(), s.sessionsNow()];

    assert.equal(s.act("archive", { workstream: a }).changed, true);
    assert.deepEqual(s.listed(P, "archived"), [[a, "Alpha", 1]]);
    assert.deepEqual([s.tasksNow(), s.sessionsNow()], associations);
    // Archived: read, moved out of, or restored. Never changed, and never a new target.
    assert.equal(s.refuse("archive", { workstream: a }), "archived");
    assert.equal(s.refuse("rename", { workstream: a, name: "Other" }), "archived");
    assert.equal(s.refuse("place-tasks", { tasks: [t2], workstream: a }), "archived");
    assert.equal(s.refuse("place-sessions", { sessions: ["claude:two"], target: inA }), "archived");
    assert.equal(s.refuse("restore", { workstream: b }), "not-archived");

    // Its saved position is free: it returns there, with what it held.
    s.act("restore", { workstream: a });
    assert.deepEqual(s.listed(P), [
      [a, "Alpha", 1],
      [b, "Beta", 2],
    ]);
    assert.deepEqual([s.tasksNow(), s.sessionsNow()], associations);

    // While it is archived again its name and its position are taken, and the owner moves its items elsewhere.
    s.act("archive", { workstream: a });
    const c = s.create(P, "Alpha");
    s.act("reorder", { project: P, order: [c, b] });
    s.act("place-tasks", { tasks: [t1], workstream: b });
    s.act("place-sessions", { sessions: ["claude:one"], target: { kind: "unassigned" } });
    assert.equal(s.refuse("restore", { workstream: a }), "name-taken");
    assert.equal(s.refuse("restore", { workstream: a, name: "Beta" }), "name-taken");
    s.act("restore", { workstream: a, name: "Alpha (earlier)" });
    assert.deepEqual(s.listed(P), [
      [c, "Alpha", 1],
      [b, "Beta", 2],
      [a, "Alpha (earlier)", 3],
    ]);
    // Restoring reclaims nothing that was moved elsewhere.
    assert.deepEqual(s.tasksNow(), [["t1", b, "", true]]);
    assert.deepEqual(s.sessionsNow(), [["claude:one", "unassigned", true]]);
  } finally {
    s.done();
  }
});

test("a project holds a bounded number of active workstreams: archiving frees a slot, and archives and other projects never count", () => {
  const s = setup();
  try {
    const max = WORKSTREAM_LIMITS.workstreams;
    const first = s.create(P, "First");
    // Fill the project to its limit: the rest are stored as the store writes them, in one transaction.
    const seed = s.db.prepare(
      "INSERT INTO workstreams(id, project, name, position, state, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 0, 1, 1)",
    );
    s.db.exec("BEGIN");
    for (let position = 2; position <= max; position++) seed.run(randomUUID(), P, `Seeded ${position}`, position);
    s.db.exec("COMMIT");
    assert.equal(s.listed(P).length, max);
    assert.equal(s.refuse("create", { project: P, name: "One more" }), "limit");

    // A full project closes no other: another project, and work with no project, have room of their own.
    const elsewhere = s.create(Q, "One more");
    s.create(null, "One more");
    s.act("archive", { workstream: elsewhere });
    s.act("restore", { workstream: elsewhere });

    // Archiving frees a slot, for a new workstream.
    s.act("archive", { workstream: first });
    const next = s.create(P, "One more");
    assert.equal(s.refuse("create", { project: P, name: "Another" }), "limit");
    // A restore needs room as a create does: into a full project it is refused, under its own name or another.
    assert.equal(s.refuse("restore", { workstream: first }), "limit");
    assert.equal(s.refuse("restore", { workstream: first, name: "First again" }), "limit");
    assert.deepEqual(s.listed(P, "archived"), [[first, "First", 1]]);

    // Or for a restore. The archived ones are kept, and never counted: the ledger holds more than the limit in all.
    s.act("archive", { workstream: next });
    s.act("restore", { workstream: first });
    assert.equal(s.refuse("restore", { workstream: next }), "limit");
    assert.deepEqual(s.listed(P, "archived"), [[next, "One more", max + 1]]);
    assert.ok(s.count("workstreams") > max);
    const active = s.listed(P);
    assert.deepEqual([active.length, new Set(active.map((w) => w[2])).size], [max, max]);
    assert.deepEqual(active[0], [first, "First", 1]);

    // A full project is still reordered whole, each position held once. An order is never longer than the limit.
    const reversed = active.map((w) => w[0] as string).reverse();
    assert.equal(s.act("reorder", { project: P, order: reversed }).changed, true);
    const positions = s.listed(P).map((w) => [w[0], w[2]]);
    assert.deepEqual(
      positions,
      reversed.map((id, i) => [id, i + 1]),
    );
    assert.equal(s.refuse("reorder", { project: P, order: [...reversed, next] }), "invalid");
  } finally {
    s.done();
  }
});

test("a write names the revision it saw: a competing window's stale write is refused whole, and a change is announced only once committed", () => {
  const s = setup();
  // A second window: its own connection to the same ledger.
  const otherDb = openDb(s.file);
  const other = new Workstreams(otherDb, { ...s.deps, onChange: undefined });
  try {
    // Both windows loaded revision 0. The first writes: when that is announced, the other connection already reads it.
    let heard = -1;
    s.hooks.onChange = () => {
      heard = other.snapshot().revision;
    };
    const a = s.create(P, "Alpha");
    assert.deepEqual([heard, s.changes()], [1, 1]);
    // The second window still holds revision 0: its write is refused whole, until it loads the organization again.
    const late = { action: "create", project: P, name: "Beta", expectedRevision: 0 };
    assert.equal(refusal(other, late), "stale");
    assert.equal(other.snapshot().workstreams.length, 1);
    const b = other.apply({ ...late, expectedRevision: 1 }).workstream as string;
    // Now the first window is the one behind.
    assert.equal(s.refuse("rename", { workstream: a, name: "Gamma" }, 1), "stale");
    // The revision is compared inside the write's own transaction: a write that lands after this request was checked
    // on its own, and before its transaction began, makes it stale.
    s.hooks.beforeWrite = () => {
      other.apply({ action: "archive", workstream: b, expectedRevision: 2 });
    };
    assert.equal(refusal(s.streams, { action: "rename", workstream: a, name: "Gamma", expectedRevision: 2 }), "stale");
    assert.deepEqual(s.listed(P), [[a, "Alpha", 1]]);
    assert.deepEqual(s.listed(P, "archived"), [[b, "Beta", 2]]);
    // Asking for what already holds writes nothing and announces nothing.
    assert.equal(s.act("rename", { workstream: a, name: "Alpha" }).changed, false);
    assert.deepEqual([s.revision(), s.changes()], [3, 1]);
  } finally {
    otherDb.close();
    s.done();
  }
});

// ---- tasks ----

test("a task is placed only within its own project, a batch is placed whole or not at all, and no task record is touched", () => {
  const s = setup();
  try {
    const [a, second, inQ] = [s.create(P, "Alpha"), s.create(P, "Second"), s.create(Q, "Other")];
    const loose = s.create(null, "Loose ends");
    const [t1, t2, tq, t0] = [s.task("t1", P), s.task("t2", P), s.task("tq", Q), s.task("t0", null)];
    const records = [s.rows("work_tasks"), s.rows("work_task_history")];
    s.act("place-tasks", { tasks: [t1, t2], workstream: a, milestone: "First" });
    s.act("place-tasks", { tasks: [t0], workstream: loose });
    assert.deepEqual(s.tasksNow(), [
      ["t0", loose, "", true],
      ["t1", a, "First", true],
      ["t2", a, "First", true],
    ]);
    // Never across projects, with or without one, and never one of a batch.
    assert.equal(s.refuse("place-tasks", { tasks: [tq], workstream: a }), "other-project");
    assert.equal(s.refuse("place-tasks", { tasks: [t0], workstream: a }), "other-project");
    assert.equal(s.refuse("place-tasks", { tasks: [t1], workstream: loose }), "other-project");
    assert.equal(s.refuse("place-tasks", { tasks: [t1, tq], workstream: second }), "other-project");
    // The task is the one the owner was looking at: its exact key, as it is now.
    assert.equal(s.refuse("place-tasks", { tasks: [{ ...t1, id: "missing" }], workstream: a }), "unknown-task");
    assert.equal(s.refuse("place-tasks", { tasks: [{ ...t1, createdAt: t1.createdAt + 1 }], workstream: a }), "task-changed");
    assert.equal(s.refuse("place-tasks", { tasks: [{ ...t1, project: Q }], workstream: inQ }), "task-changed");
    // And at the revision the board showed for it. One that is absent or malformed is never read as the current one.
    const { expectedTaskRevision: shown, ...bare } = t1;
    assert.deepEqual([shown, s.subject("t1")], [1, t1]);
    for (const expectedTaskRevision of [undefined, null, 0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      assert.equal(s.refuse("place-tasks", { tasks: [{ ...bare, expectedTaskRevision }], workstream: second }), "invalid");
      assert.equal(s.refuse("place-tasks", { tasks: [{ ...bare, expectedTaskRevision }], workstream: null }), "invalid");
    }
    assert.equal(s.refuse("place-tasks", { tasks: [bare], workstream: second }), "invalid");
    assert.equal(s.refuse("place-tasks", { tasks: [{ ...t1, revision: 1 }], workstream: second }), "invalid");
    // A revision the task isn't at now places nothing and clears nothing: not even the other task of a batch.
    for (const expectedTaskRevision of [shown + 1, shown + 7]) {
      assert.equal(s.refuse("place-tasks", { tasks: [t2, { ...t1, expectedTaskRevision }], workstream: second }), "task-changed");
      assert.equal(s.refuse("place-tasks", { tasks: [t2, { ...t1, expectedTaskRevision }], workstream: null }), "task-changed");
    }
    // One task is one key: named at two revisions it is named twice.
    assert.equal(s.refuse("place-tasks", { tasks: [t1, { ...t1, expectedTaskRevision: shown + 1 }], workstream: a }), "invalid");
    assert.equal(s.refuse("place-tasks", { tasks: [t1, t1], workstream: a }), "invalid");
    assert.equal(s.refuse("place-tasks", { tasks: [], workstream: a }), "invalid");
    assert.equal(s.refuse("place-tasks", { tasks: [t1] }), "invalid");
    assert.equal(s.refuse("place-tasks", { tasks: [t1], workstream: null, milestone: "First" }), "invalid");
    assert.equal(s.refuse("place-tasks", { tasks: [t1], workstream: randomUUID() }), "unknown-workstream");

    assert.equal(s.act("place-tasks", { tasks: [t1, t2], workstream: a, milestone: "First" }).changed, false);
    s.act("place-tasks", { tasks: [t2], workstream: second });
    // Cleared: back to the project's default plan.
    s.act("place-tasks", { tasks: [t1], workstream: null });
    assert.equal(s.act("place-tasks", { tasks: [t1], workstream: null }).changed, false);
    assert.deepEqual(s.tasksNow(), [
      ["t0", loose, "", true],
      ["t2", second, "", true],
    ]);
    // Every placement the owner made is still stored, and the tasks are as they were.
    assert.equal(s.count("workstream_task_placements"), 5);
    assert.deepEqual([s.rows("work_tasks"), s.rows("work_task_history")], records);
  } finally {
    s.done();
  }
});

test("a task edited to another project and back is not shown where it once was: the old key is kept as history", () => {
  const s = setup();
  try {
    const [a, b] = [s.create(P, "In alpha"), s.create(Q, "In beta")];
    const first = s.task("t1", P);
    s.act("place-tasks", { tasks: [first], workstream: a, milestone: "First" });
    // The owner edits the task into Q: it keeps its own project, and its placement in P is history.
    s.retarget("t1", Q);
    assert.deepEqual(s.tasksNow(), [["t1", a, "First", false]]);
    // The board is loaded again: the task is in Q now, at its next revision. It is named by the project it is in.
    const inQ = s.subject("t1");
    assert.deepEqual(inQ, { ...first, project: Q, expectedTaskRevision: first.expectedTaskRevision + 1 });
    assert.equal(s.refuse("place-tasks", { tasks: [first], workstream: a }), "task-changed");
    assert.equal(s.refuse("place-tasks", { tasks: [{ ...inQ, project: P }], workstream: a }), "task-changed");
    assert.equal(s.refuse("place-tasks", { tasks: [{ ...inQ, project: P }], workstream: null }), "task-changed");
    assert.equal(s.refuse("place-tasks", { tasks: [inQ], workstream: a }), "other-project");
    s.act("place-tasks", { tasks: [inQ], workstream: b });
    // And back into P: neither earlier placement comes back.
    s.retarget("t1", P);
    assert.deepEqual(s.tasksNow(), [
      ["t1", a, "First", false],
      ["t1", b, "", false],
    ]);
    // Loaded again, it has the key it first had, at a later revision. There is nothing of the owner's to clear.
    const inP = s.subject("t1");
    assert.deepEqual(inP, { ...first, expectedTaskRevision: first.expectedTaskRevision + 2 });
    assert.equal(s.refuse("place-tasks", { tasks: [{ ...inP, project: Q }], workstream: b }), "task-changed");
    assert.equal(s.act("place-tasks", { tasks: [inP], workstream: null }).changed, false);
    // Placing it again is the owner's choice, made now: a new placement.
    s.act("place-tasks", { tasks: [inP], workstream: a });
    assert.deepEqual(s.tasksNow(), [
      ["t1", a, "", true],
      ["t1", b, "", false],
    ]);
    s.retarget("t1", Q);
    assert.deepEqual(s.tasksNow(), [
      ["t1", a, "", false],
      ["t1", b, "", false],
    ]);
    assert.equal(s.count("workstream_task_placements"), 3);
    // A task record of a schema that can't be read is no task to place, and no placement applies to it.
    const t2 = s.task("t2", P);
    s.act("place-tasks", { tasks: [t2], workstream: a });
    s.db.exec("UPDATE work_tasks SET schema = 'task/9' WHERE id = 't2'");
    assert.deepEqual(s.tasksNow()[1], ["t2", a, "", false]);
    assert.equal(s.refuse("place-tasks", { tasks: [t2], workstream: null }), "unknown-task");
  } finally {
    s.done();
  }
});

test("a placement write prepared before a task left its project and came back is refused whole, and lands once the board is loaded again", () => {
  const s = setup();
  try {
    const [a, b] = [s.create(P, "Alpha"), s.create(P, "Beta")];
    const [moved, steady] = [s.task("t1", P), s.task("t2", P)];
    s.act("place-tasks", { tasks: [moved, steady], workstream: a, milestone: "First" });
    // A window loads the organization and the board, and prepares its writes against what it sees: each names the
    // organization's revision, and each task's.
    const seen = s.revision();
    const delayed = [
      // The placement t1 has now, asked for again: once that one is history, it would be made anew.
      { tasks: [moved], workstream: a, milestone: "First" },
      // With the task that doesn't change, which each of these would move or clear on its own.
      { tasks: [steady, moved], workstream: b },
      { tasks: [moved, steady], workstream: b, milestone: "Second" },
      { tasks: [steady, moved], workstream: null },
    ];
    // Before they arrive the owner edits t1 into Q and back into P. The organization isn't changed: its revision stands.
    s.retarget("t1", Q);
    s.retarget("t1", P);
    assert.equal(s.revision(), seen);
    assert.deepEqual(s.tasksNow(), [
      ["t1", a, "First", false],
      ["t2", a, "First", true],
    ]);
    // Loaded again, t1 has the very key the delayed writes name. Only its revision tells them from a write made now.
    const fresh = s.subject("t1");
    assert.deepEqual(fresh, { ...moved, expectedTaskRevision: moved.expectedTaskRevision + 2 });
    const ledger = () => [s.revision(), s.changes(), s.count("audit_log"), s.rows("workstream_task_placements"), s.rows("workstreams"), s.tasksNow()];
    const before = ledger();
    const [told, recorded] = [s.changes(), s.count("audit_log")];
    // Each is refused whole: no placement is stored for either task, nothing is recorded and no page is told.
    for (const write of delayed) assert.equal(s.refuse("place-tasks", write, seen), "task-changed");
    assert.deepEqual(ledger(), before);
    assert.equal(s.count("workstream_task_placements"), 2);

    // Against the same organization revision, the same batch with t1 as the board shows it now is applied whole.
    const placed = s.streams.apply({ action: "place-tasks", tasks: [steady, fresh], workstream: b, milestone: "Second", expectedRevision: seen });
    assert.equal(placed.changed, true);
    assert.deepEqual(s.tasksNow(), [
      ["t1", b, "Second", true],
      ["t2", b, "Second", true],
    ]);
    assert.deepEqual([s.revision(), s.changes(), s.count("audit_log"), s.count("workstream_task_placements")], [seen + 1, told + 1, recorded + 1, 4]);
    // Clearing is held to the same: the revision the delayed window saw clears neither task, the current one both.
    assert.equal(s.refuse("place-tasks", { tasks: [steady, moved], workstream: null }), "task-changed");
    assert.equal(s.act("place-tasks", { tasks: [steady, fresh], workstream: null }).changed, true);
    assert.deepEqual(s.tasksNow(), []);
    assert.equal(s.count("workstream_task_placements"), 6);
  } finally {
    s.done();
  }
});

// ---- sessions ----

test("only a top session the engine knows takes a choice, whatever its provider; several move in one batch, whole or not at all", () => {
  const s = setup();
  try {
    const a = s.create(P, "Alpha");
    for (const key of ["claude:one", "grok:two", "deepseek:three", "codex:top", "claude:café"]) s.session(key);
    s.session("codex:child", "codex:top");
    s.session("codex:orphan", ""); // subordinate, its owner not known
    s.session("codex:unread", null, 0); // its log hasn't said yet whether it is subordinate
    const sessions = s.rows("sessions");
    const [general, unassigned, automatic] = [{ kind: "general", project: P }, { kind: "unassigned" }, { kind: "automatic" }];
    s.act("place-sessions", { sessions: ["claude:one", "grok:two", "codex:top"], target: { kind: "workstream", workstream: a } });
    s.act("place-sessions", { sessions: ["deepseek:three"], target: general });
    assert.deepEqual(s.sessionsNow(), [
      ["claude:one", `workstream ${a}`, true],
      ["codex:top", `workstream ${a}`, true],
      ["deepseek:three", `general ${P}`, true],
      ["grok:two", `workstream ${a}`, true],
    ]);

    // A native child follows its owner. A session that isn't known, or isn't classified yet, is never taken for top.
    assert.equal(s.refuse("place-sessions", { sessions: ["codex:child"], target: general }), "subordinate-session");
    assert.equal(s.refuse("place-sessions", { sessions: ["codex:orphan"], target: unassigned }), "subordinate-session");
    for (const key of ["codex:unread", "codex:missing", "unknown:one", "no-colon", "claude:ONE"])
      assert.equal(s.refuse("place-sessions", { sessions: [key], target: general }), "unknown-session");
    // A key names a session only exactly as written: nothing is trimmed, folded or composed into another's key.
    for (const key of ["claude:one ", " claude:one", "CLAUDE:one", "claude:café", "claude:", ":one"])
      assert.equal(s.refuse("place-sessions", { sessions: [key], target: general }), "unknown-session");
    // And one that isn't well-formed Unicode is no key at all: storage would rewrite it.
    for (const key of ["claude:one\ud800", "claude:\udc00one", "cla\ud83dude:one"])
      assert.equal(s.refuse("place-sessions", { sessions: [key], target: general }), "invalid");
    assert.equal(s.refuse("place-sessions", { sessions: ["codex:missing"], target: automatic }), "unknown-session");
    assert.equal(s.refuse("place-sessions", { sessions: ["claude:one", "codex:child"], target: unassigned }), "subordinate-session");
    assert.equal(s.refuse("place-sessions", { sessions: ["claude:one", "claude:one"], target: unassigned }), "invalid");
    // General is a real project's: exactly one the engine places folders in now.
    for (const project of [INSIDE, GONE])
      assert.equal(s.refuse("place-sessions", { sessions: ["claude:one"], target: { kind: "general", project } }), "unknown-project");
    assert.equal(s.refuse("place-sessions", { sessions: ["claude:one"], target: { kind: "general", project: null } }), "invalid");
    assert.equal(s.refuse("place-sessions", { sessions: ["claude:one"], target: { kind: "elsewhere" } }), "invalid");
    assert.equal(s.refuse("place-sessions", { sessions: ["claude:one"], target: { ...unassigned, project: P } }), "invalid");

    // Unassigned is a choice of its own. Automatic clears the choice.
    s.act("place-sessions", { sessions: ["claude:one", "grok:two"], target: unassigned });
    assert.equal(s.act("place-sessions", { sessions: ["claude:one"], target: unassigned }).changed, false);
    s.act("place-sessions", { sessions: ["grok:two"], target: automatic });
    assert.equal(s.act("place-sessions", { sessions: ["grok:two"], target: automatic }).changed, false);
    assert.deepEqual(s.sessionsNow(), [
      ["claude:one", "unassigned", true],
      ["codex:top", `workstream ${a}`, true],
      ["deepseek:three", `general ${P}`, true],
    ]);
    // No session record, visibility or link was written.
    assert.equal(s.rows("sessions"), sessions);

    // A session later found to be subordinate keeps the owner's choice, not applied. It can only be cleared.
    s.db.exec("UPDATE sessions SET parent = 'claude:one' WHERE key = 'codex:top'");
    assert.deepEqual(s.sessionsNow()[1], ["codex:top", `workstream ${a}`, false]);
    assert.equal(s.refuse("place-sessions", { sessions: ["codex:top"], target: unassigned }), "subordinate-session");
    assert.equal(s.act("place-sessions", { sessions: ["codex:top"], target: automatic }).changed, true);
    assert.equal(s.sessionsNow().length, 2);
    assert.equal(s.count("workstream_session_choices"), 8);
  } finally {
    s.done();
  }
});

/** An integration that lists its own sessions: `lists` is what it answers when asked for one session id. */
function external(lists: Record<string, unknown[] | null>) {
  /** A session as the integration lists it: its key, its integration and its own session id. */
  const view = (id: string, more: Record<string, unknown> = {}) => ({ key: `bot:${id}`, agent: "bot", sessionId: id, ...more });
  const list = (_limit: number, id?: string) => {
    const listed = lists[id ?? ""];
    if (listed === null) throw new Error("the listing failed");
    return listed ?? [];
  };
  const bot = { id: "bot", workbench: { list } };
  return { view, integrations: { get: (id: string) => (id === "bot" ? bot : undefined) } as never };
}

test("a session the ledger doesn't list is known only when its own integration lists exactly it: integration, full key and session id", () => {
  const db = openDb(":memory:");
  try {
    const lists: Record<string, unknown[] | null> = {};
    const { view, integrations } = external(lists);
    Object.assign(lists, {
      top: [view("top")],
      "with:colon": [view("with:colon")],
      child: [view("child", { parentKey: "bot:top" })],
      orphan: [view("orphan", { parentKey: null })],
      twice: [view("twice"), view("twice")],
      // Another session's row is no answer for this one.
      other: [view("top")],
      // The expected key with another session id, an empty one or none is not evidence.
      "wrong-id": [view("wrong-id", { sessionId: "top" })],
      "empty-id": [view("empty-id", { sessionId: "" })],
      "no-id": [{ key: "bot:no-id", agent: "bot" }],
      // Nor is the expected session id under another key, or the expected key from another integration.
      "wrong-key": [view("wrong-key", { key: "bot:top" })],
      "wrong-agent": [view("wrong-agent", { agent: "other" })],
      // One exact row and one that claims the same key for another session: ambiguous.
      shadowed: [view("shadowed"), view("shadowed", { sessionId: "top" })],
      failing: null,
      // Listed exactly, but not well-formed Unicode: never a key.
      "broken\ud800": [view("broken\ud800")],
    });
    const standing = sessionStanding(db, ledgerOwners(db), integrations);
    const expected: Record<string, string> = {
      "bot:top": "top",
      "bot:with:colon": "top",
      "bot:child": "subordinate",
      "bot:orphan": "subordinate",
      "bot:twice": "unknown",
      "bot:other": "unknown",
      "bot:wrong-id": "unknown",
      "bot:empty-id": "unknown",
      "bot:no-id": "unknown",
      "bot:wrong-key": "unknown",
      "bot:wrong-agent": "unknown",
      "bot:shadowed": "unknown",
      "bot:failing": "unknown",
      "bot:broken\ud800": "unknown",
      "bot:none": "unknown",
      "none:top": "unknown",
      "bot:": "unknown",
      ":top": "unknown",
      bot: "unknown",
      "bot:TOP": "unknown",
      "bot:top ": "unknown",
    };
    for (const [key, is] of Object.entries(expected)) assert.equal(standing(key), is, JSON.stringify(key));
  } finally {
    db.close();
  }
});

test("the session hierarchy is asked first: a record the ledger keeps without listing it is never made top by an integration's listing", () => {
  const db = openDb(":memory:");
  try {
    const lists: Record<string, unknown[] | null> = {};
    const { view, integrations } = external(lists);
    // Every one of these is listed by the integration as a top session.
    for (const id of ["held", "owned", "lost", "unread", "absent", "odd", "kept"]) lists[id] = [view(id)];
    // Records the ledger keeps but doesn't list (no updated_at): usage or a hierarchy report came first.
    const keep = db.prepare("INSERT INTO sessions(key, agent, session_id, parent, classified, updated_at) VALUES (?, 'bot', ?, ?, ?, ?)");
    keep.run("bot:held", "held", null, 1, null);
    keep.run("bot:owned", "owned", "bot:top", 1, null);
    keep.run("bot:lost", "lost", "", 1, null); // subordinate, its owner not known
    keep.run("bot:unread", "unread", null, 0, null);
    keep.run("bot:odd", "another", null, 1, null); // the record under this key is another session's
    keep.run("bot:kept", "kept", null, 1, 1); // listed by the ledger itself

    // An integration whose sessions have no hierarchy in the ledger: an external session stays supported, with or
    // without a record of its own, and a recorded owner is still final.
    const generic = sessionStanding(db, ledgerOwners(db), integrations);
    const keys = ["bot:held", "bot:owned", "bot:lost", "bot:unread", "bot:absent", "bot:odd", "bot:kept"];
    assert.deepEqual(keys.map(generic), ["top", "subordinate", "subordinate", "top", "top", "unknown", "top"]);

    // An agent whose logs say whether each session is subordinate: until one has, the listing proves nothing.
    const reporting = sessionStanding(db, ledgerOwners(db, [{ id: "bot", reportsOwnership: true }]), integrations);
    assert.deepEqual(keys.map(reporting), ["top", "subordinate", "subordinate", "unknown", "unknown", "unknown", "top"]);
    db.exec("UPDATE sessions SET classified = 1 WHERE key = 'bot:unread'");
    assert.equal(reporting("bot:unread"), "top");
    // The ledger's own listing never outranks the hierarchy either, and a lookup that fails is unknown.
    db.exec("UPDATE sessions SET parent = 'bot:held' WHERE key = 'bot:kept'");
    assert.equal(reporting("bot:kept"), "subordinate");
    const unreadable = () => {
      throw new Error("the hierarchy can't be read");
    };
    const failing = sessionStanding(db, unreadable, integrations);
    assert.deepEqual(["bot:held", "bot:kept", "bot:absent"].map(failing), ["unknown", "unknown", "unknown"]);
  } finally {
    db.close();
  }
});

// ---- the owner's interface ----

test("over HTTP the owner's app and a paired browser read and change the organization, and no other credential does", async () => {
  const ROUTE = "/api/v1/workbench/workstreams";
  const dir = mkdtempSync(join(home, "http-"));
  const db = openDb(":memory:");
  const engine = new Engine(db, []);
  let changes = 0;
  engine.on("change", () => {
    changes++;
  });
  const workstreams = new Workstreams(db, {
    projects: { contactProject: (folder) => (folder === P ? ref(P) : null) },
    sessions: sessionStanding(db, ledgerOwners(db)),
    onChange: () => engine.emit("change"),
  });
  const { server, base } = await serveWorkbench({ db, dataDir: dir, webDir: dir, engine, integrations: workbenchIntegrations(db), workstreams });
  const send = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  try {
    const app = { authorization: APP_BEARER };
    // With no legacy intake service, the optional inbox is absent and accepts no decisions (ADR 0008).
    assert.deepEqual(await send("GET", ROUTE + "/initiative", app), { status: 200, body: null });
    assert.equal((await send("POST", ROUTE + "/initiative", app, {})).status, 404);
    assert.equal((await send("POST", ROUTE + "/initiative/settings", app, {})).status, 404);
    assert.deepEqual((await send("GET", ROUTE + "/earlier", app)).body, { revision: 0, items: [], policies: [], publications: [], suppressions: [] });
    assert.equal(changes, 0);
    // A browser signs in the way `npm run open` does it: with a code the app's bearer can ask for.
    const bind = randomBytes(32).toString("hex");
    const { code } = (await send("POST", "/api/v1/workbench/pair-codes", app, {})).body;
    const paired = await fetch(`${base}/api/v1/workbench/pair`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ code, bind }) });
    const browser = { origin: base, cookie: (paired.headers.get("set-cookie") as string).split(";")[0], "x-workbench-bind": bind };
    const create = { action: "create", project: P, name: "Alpha", expectedRevision: 0 };

    // No credential, the hook's key and an agent's key read nothing and change nothing.
    const hook = { "x-hook-key": readServerFile(dir)?.hookKey as string };
    for (const wrong of [{}, hook, { "x-agent-key": randomBytes(32).toString("hex") }] as Array<Record<string, string>>) {
      assert.equal((await send("GET", ROUTE, wrong)).status, 401);
      assert.equal((await send("GET", ROUTE + "/activity?project=", wrong)).status, 401);
      assert.equal((await send("GET", ROUTE + "/earlier", wrong)).status, 401);
      assert.equal((await send("POST", ROUTE, wrong, create)).status, 401);
    }
    assert.deepEqual((await send("GET", ROUTE + "/activity?project=", browser)).body, { rows: [], next: null, stale: false });
    assert.equal((await send("GET", ROUTE + "/activity?project=&kind=Other", app)).status, 400);
    assert.equal((await send("POST", ROUTE + "/activity?project=", app, {})).status, 405);
    const empty = await send("GET", ROUTE, app);
    assert.deepEqual([empty.status, empty.body.schema, empty.body.revision, changes], [200, "workstreams/1", 0, 0]);

    const made = await send("POST", ROUTE, app, create);
    assert.deepEqual([made.status, made.body.ok, made.body.changed, made.body.snapshot.revision, changes], [200, true, true, 1, 1]);
    // A paired browser is the owner too: it reads the same organization and changes it, from the workbench page only.
    const seen = await send("GET", ROUTE, browser);
    assert.equal(seen.body.workstreams[0].id, made.body.workstream);
    const renamed = await send("POST", ROUTE, browser, { action: "rename", workstream: made.body.workstream, name: "Beta", expectedRevision: 1 });
    assert.deepEqual([renamed.status, renamed.body.snapshot.workstreams[0].name, changes], [200, "Beta", 2]);
    const { origin: _origin, ...elsewhere } = browser;
    assert.equal((await send("POST", ROUTE, elsewhere, create)).status, 403);

    // A stale write and a conflict answer 409 with the organization as it is now; a malformed one answers 400.
    const stale = await send("POST", ROUTE, app, create);
    assert.deepEqual([stale.status, stale.body.code, stale.body.snapshot.revision], [409, "stale", 2]);
    const taken = await send("POST", ROUTE, app, { ...create, name: "Beta", expectedRevision: 2 });
    assert.deepEqual([taken.status, taken.body.code, taken.body.snapshot.workstreams.length], [409, "name-taken", 1]);
    const malformed = await send("POST", ROUTE, app, { action: "delete", expectedRevision: 2 });
    assert.deepEqual([malformed.status, malformed.body.code, "snapshot" in malformed.body], [400, "invalid", false]);
    assert.equal((await send("PUT", ROUTE, app, {})).status, 405);
    // A paired browser previews an import of its own grouping on the same route. One that can't be read answers 400.
    const source = JSON.stringify({ tasks: {}, sessions: { "claude:gone": "" } });
    const previewed = await send("POST", ROUTE, browser, { action: "import", source, preview: true, expectedRevision: 2 });
    assert.deepEqual([previewed.status, previewed.body.changed, previewed.body.import.entries[0].outcome], [200, false, "unavailable"]);
    assert.equal((await send("POST", ROUTE, {}, { action: "import", source, preview: true, expectedRevision: 2 })).status, 401);
    const unreadable = await send("POST", ROUTE, browser, { action: "import", source: "{", preview: true, expectedRevision: 2 });
    assert.deepEqual([unreadable.status, unreadable.body.code], [400, "invalid"]);
    // Pages were told of the two committed changes, and of nothing that was refused.
    assert.equal(changes, 2);
  } finally {
    server.close();
    server.closeAllConnections();
    db.close();
  }
});

test("the organization decides nothing: only the composition root and the owner's routes import it, and only it names its tables", () => {
  const SRC = resolve(import.meta.dirname, "..", "src");
  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : [],
    );
  const sources = sourceFiles(SRC).map((file) => [relative(SRC, file).replaceAll("\\", "/"), readFileSync(file, "utf8")] as const);
  const naming = (pattern: RegExp) => sources.filter(([, text]) => pattern.test(text)).map(([name]) => name);
  assert.deepEqual(naming(/from "\.{1,2}\/(?:[\w-]+\/)*workstreams\.ts"/).sort(), ["compose.ts", "organize.ts", "server.ts"]);
  const tables = /\bworkstream_(revision|task_placements|session_choices|bindings|sightings|session_matches|imports|import_groups|import_entries|batches)\b/;
  assert.deepEqual(naming(tables).sort(), ["migrations.ts", "workstreams.ts"]);
  // What it imports: types, the audit log, and one table of limits. No module that authorizes, bills, messages or claims.
  const own = sources.find(([name]) => name === "workstreams.ts")![1];
  const imports = [...own.matchAll(/from "(\.[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), [
    "./api-types.ts",
    "./browser-grouping.ts",
    "./db.ts",
    "./grouping-evidence.ts",
    "./grouping-source.ts",
    "./messaging/audit.ts",
    "./messaging/integration.ts",
    "./messaging/projects.ts",
    "./session-hierarchy.ts",
    "./working-state.ts",
    "./workstream-checkouts.ts",
    "./workstream-reservations.ts",
  ]);
  const names = sources.find(([name]) => name === "workstream-reservations.ts")![1];
  assert.deepEqual([...names.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort(), ["./db.ts", "./workstream-name.ts"]);
  // The name key is shared with the inspector. It can only read the frozen API limit.
  const key = sources.find(([name]) => name === "workstream-name.ts")![1];
  assert.deepEqual(
    [...key.matchAll(/from "([^"]+)"/g)].map((m) => m[1]),
    ["./api-types.ts"],
  );
  assert.doesNotMatch(key, /\bimport\(|\brequire\(|\bfetch\(/);
  // Session organization (docs/adr/0008-session-organization.md) is for display as well: the composition root builds it,
  // the owner's routes and its two tools reach it, and list_tasks may carry its reminder. Only it names its tables,
  // beside the store of the setting and of the calls it counts, and the restoration of a checkpoint, which settles every
  // table of the ledger by its name (docs/adr/0010-development-coordination.md, decision 12).
  assert.deepEqual(naming(/from "\.{1,2}\/(?:[\w-]+\/)*organize\.ts"/).sort(), ["compose.ts", "organize-tools.ts", "server.ts", "working-claims-tools.ts"]);
  assert.deepEqual(naming(/\b(session_places|session_purposes|session_reminders|organized_workstreams)\b/).sort(), [
    "deployment/reconcile.ts",
    "migrations.ts",
    "organize.ts",
  ]);
  const settled = ["deployment/allowed.ts", "deployment/reconcile.ts"];
  assert.deepEqual(naming(/\b(organize_calls|organize_identity)\b/).sort(), [...settled, "migrations.ts", "organize.ts", "working-claims.ts"]);
  // It starts and sends nothing: no messenger, wake-up, turn, billing or launcher is within its reach.
  for (const file of ["organize.ts", "organize-tools.ts", "organize-evidence.ts", "session-place.ts"])
    assert.doesNotMatch(
      sources.find(([name]) => name === file)![1],
      /from "[^"]*(messenger|wakes|turns|billing|launch|delivery|knowledge)[^"]*"|\bfetch\(|\bimport\(/,
      file,
    );
  // The projection reads the ledger. Only the owner organization service consumes it.
  assert.deepEqual(naming(/from "\.\.?\/(?:[\w-]+\/)*grouping-evidence\.ts"/), ["workstreams.ts"]);
  const projection = sources.find(([name]) => name === "grouping-evidence.ts")![1];
  assert.deepEqual([...projection.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort(), ["./api-types.ts", "./db.ts", "./grouping-source.ts", "node:crypto"]);
  assert.deepEqual(naming(/from "\.\.?\/(?:[\w-]+\/)*grouping-source\.ts"/).sort(), ["grouping-evidence.ts", "workstreams.ts"]);
  assert.doesNotMatch(sources.find(([name]) => name === "grouping-source.ts")![1], /^import |\bimport\(|\brequire\(|\bfetch\(/m);
  // The checkout verifier (W2) is for display too: the composition root builds it, the organization takes its types,
  // and all it imports is the engine's own placement of folders.
  assert.deepEqual(naming(/from "\.{1,2}\/(?:[\w-]+\/)*workstream-checkouts\.ts"/).sort(), ["compose.ts", "organize.ts", "workstreams.ts"]);
  const verifier = sources.find(([name]) => name === "workstream-checkouts.ts")![1];
  const reads = [...verifier.matchAll(/from "(\.[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(reads, ["./messaging/projects.ts"]);
  // The reader of a browser's grouping (W3) runs in the page too: it imports nothing at all.
  assert.doesNotMatch(sources.find(([name]) => name === "browser-grouping.ts")![1], /^import |\bimport\(|\brequire\(/m);
});
