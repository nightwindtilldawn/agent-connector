// Workbench workstreams, increment W3 (docs/workbench-workstreams-and-board-transition.md): bringing a browser's own
// grouping into the engine's organization. Everything here is synthetic: temporary ledgers, made-up projects, tasks
// and sessions, and sources written as the page writes them. No browser's storage is read.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Board, BoardTask, WorkstreamImportDecisions, WorkstreamsChange } from "../src/api-types.ts";
import { GROUPING_LIMITS, groupKey, readBrowserGrouping } from "../src/browser-grouping.ts";
import { type Db, openDb } from "../src/db.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { TASK_LIMITS, WorkingState } from "../src/working-state.ts";
import { sessionStanding, WORKSTREAM_LIMITS, WorkstreamError, Workstreams } from "../src/workstreams.ts";
import { type Layout, placementKey, workspace } from "../web/src/workspace.ts";
import { freshLedger } from "./ledger.ts";

const home = mkdtempSync(join(tmpdir(), "ac-import-"));
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

const P = "C:\\work\\alpha";
const Q = "C:\\work\\beta";
/** A folder that no longer resolves. */
const GONE = "C:\\work\\removed";
const TABLES = "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name";
const IMPORTS = ["workstream_imports", "workstream_import_groups", "workstream_import_entries"];

type Named = { project: string | null; id: string; createdAt: number };
/** A task's key and a session's target exactly as the page writes them (web/src/workspace.ts). */
const key = ({ project, id, createdAt }: Named) => placementKey({ project, id, createdAt } as BoardTask);
const at = (project: string | null, name: string) => JSON.stringify([project ?? "", name]);
/** A browser's stored text: each task with its label and milestone, and each session with its target. */
const saved = (tasks: Array<[Named, string, string?]>, sessions: Record<string, string> = {}) => {
  const layout: Layout = { tasks: Object.fromEntries(tasks.map(([t, stream, milestone = "Tasks"]) => [key(t), { stream, milestone }])), sessions };
  return JSON.stringify(layout);
};
const read = (raw: unknown) => {
  const result = readBrowserGrouping(raw);
  return result.ok ? result.grouping : assert.fail(result.message);
};

const dump = (db: Db, which: (name: string) => boolean) => {
  const tables = (db.prepare(TABLES).all() as Array<{ name: string }>).filter(({ name }) => which(name));
  return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all()]));
};
/** Every row outside the organization's own tables and the audit log, which records each owner act. */
const everythingElse = (db: Db) => dump(db, (name) => !name.startsWith("workstream") && name !== "audit_log");

const groupsOf = ({ import: made }: WorkstreamsChange) => made!.groups.map((g) => [g.name, g.outcome, g.reason]);
const entriesOf = ({ import: made }: WorkstreamsChange) => made!.entries.map((e) => [e.kind === "task" ? e.id : e.session, e.outcome, e.reason]);

function setup() {
  const file = join(mkdtempSync(join(home, "ledger-")), "ledger.db");
  const db = freshLedger(file);
  let now = 1_000;
  let changes = 0;
  const deps = {
    projects: { contactProject: (folder: string) => (folder === P || folder === Q ? { id: folder, kind: "git" as const } : null) },
    sessions: sessionStanding(db, ledgerOwners(db, [{ id: "codex", reportsOwnership: true }])),
    onChange: () => {
      changes++;
    },
    clock: () => ++now,
  };
  const streams = new Workstreams(db, deps);
  const tasks = new WorkingState(db);
  const revision = () => streams.snapshot().revision;
  const act = (action: string, fields: Record<string, unknown>) => streams.apply({ action, expectedRevision: revision(), ...fields });
  /** What an import asks for, against the revision the ledger is at now. */
  const request = (source: string, decisions?: WorkstreamImportDecisions) => ({
    action: "import" as const,
    source,
    ...(decisions && { decisions }),
    expectedRevision: revision(),
  });
  const preview = (source: string, decisions?: WorkstreamImportDecisions) => streams.apply({ ...request(source, decisions), preview: true });
  /** An import as the owner makes one: previewed, then written with the fingerprint the preview answered. */
  const bring = (source: string, decisions?: WorkstreamImportDecisions) => {
    const asked = request(source, decisions);
    const shown = streams.apply({ ...asked, preview: true });
    const write = { ...asked, fingerprint: shown.fingerprint };
    return { shown, write, done: streams.apply(write) };
  };
  /** Everything a write could change: the organization, its receipts, the audit log, and what pages were told. */
  const stored = () => JSON.stringify([changes, dump(db, (name) => name.startsWith("workstream") || name === "audit_log")]);
  /** The code a request is refused with. It writes and announces nothing. */
  const refuse = (asked: Record<string, unknown>) => {
    const before = stored();
    try {
      streams.apply(asked);
    } catch (error) {
      if (!(error instanceof WorkstreamError)) throw error;
      assert.equal(stored(), before, "a refusal writes nothing");
      return error.code;
    }
    return assert.fail("the import was not refused");
  };
  const create = (project: string | null, name: string) => act("create", { project, name }).workstream as string;
  const session = (sessionKey: string, parent: string | null = null) => {
    const colon = sessionKey.indexOf(":");
    const insert = db.prepare("INSERT INTO sessions(key, agent, session_id, updated_at, parent, classified) VALUES (?, ?, ?, 1, ?, 1)");
    insert.run(sessionKey, sessionKey.slice(0, colon), sessionKey.slice(colon + 1), parent);
  };
  const task = (id: string, project: string | null): Named => {
    const [made] = tasks.create([{ id, title: `Task ${id}`, objective: "Do it.", acceptance: ["It works."], project }], ++now);
    return { project, id, createdAt: made.createdAt };
  };
  /** The owner edits a task's record, as the task form does. */
  const edit = (id: string, change: Record<string, unknown>) => {
    const { schema: _schema, revision: from, createdAt: _created, updatedAt: _updated, ...record } = tasks.task(id)!;
    tasks.update({ ...record, ...change }, from, ++now);
  };
  const place = (t: Named, workstream: string | null) =>
    act("place-tasks", { tasks: [{ ...t, expectedTaskRevision: tasks.task(t.id)!.revision }], workstream });
  const choose = (sessionKey: string, target: Record<string, unknown>) => act("place-sessions", { sessions: [sessionKey], target });
  const named = () => Object.fromEntries(streams.snapshot().workstreams.map((w) => [w.name, w.id]));
  const tasksNow = () => streams.snapshot().tasks.flatMap((t) => (t.applies ? [[t.task, t.workstream, t.milestone]] : []));
  const sessionsNow = () => streams.snapshot().sessions.map((c) => [c.session, Object.values(c.target).join(" ")]);
  const count = (table: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
  return {
    ...{ file, db, deps, streams, revision, act, request, preview, bring, stored, refuse, create, session, task, edit, place, choose },
    ...{ named, tasksNow, sessionsNow, count, changes: () => changes, done: () => db.close() },
  };
}

// ---- the source, read the same way by the browser and the engine ----

test("a source is read as the page writes it: exact keys, projectless tasks, milestones, groups only sessions name, and explicit Unassigned", () => {
  const [one, loose, odd] = [
    { project: P, id: "t1", createdAt: 1 },
    { project: null, id: "t2", createdAt: 2 },
    { project: P, id: "t3", createdAt: 3 },
  ];
  const tasks: Array<[Named, string, string?]> = [
    [one, "Checkout", "First"],
    [loose, "Loose ends"],
    [odd, "", ""], // the page shows an empty label in the default plan
  ];
  const sessions = { "claude:two": "", "claude:one": at(P, "Only sessions"), "grok:with:colon": at(null, "Loose ends") };
  const source = saved(tasks, sessions);
  const grouping = read(source);
  assert.deepEqual(grouping.problems, []);
  assert.deepEqual(grouping.groups, [
    { project: "", name: "Loose ends" },
    { project: P, name: "Checkout" },
    { project: P, name: "Only sessions" },
    { project: P, name: "Task plan" },
  ]);
  assert.deepEqual(
    grouping.tasks.map((t) => [t.project, t.id, t.createdAt, t.group.name, t.milestone]),
    [
      [P, "t1", 1, "Checkout", "First"],
      [P, "t3", 3, "Task plan", ""],
      ["", "t2", 2, "Loose ends", "Tasks"],
    ],
  );
  assert.deepEqual(
    grouping.sessions.map((s) => [s.session, s.group?.name ?? null]),
    [
      ["claude:one", "Only sessions"],
      ["claude:two", null],
      ["grok:with:colon", "Loose ends"],
    ],
  );
  // Its groups are the workstreams the page itself makes of these placements.
  const empty = { column: "ready", notes: [], offers: [], requests: [], endedClaims: [], endedOffers: [], earlierReviews: [] };
  const board = { tasks: [one, loose, odd].map((t) => ({ ...t, ...empty })), projects: [], designations: [] } as unknown as Board;
  const page = workspace(board, [], [], JSON.parse(source) as Layout);
  assert.deepEqual(page.streams.map((s) => s.id).sort(), grouping.groups.filter((g) => g.name !== "Only sessions").map(groupKey));
  // The order a browser happened to write them in is no difference. What they say is.
  const reordered = read(saved(tasks.toReversed(), Object.fromEntries(Object.entries(sessions).toReversed())));
  assert.deepEqual(reordered, grouping);
  assert.notEqual(read(saved(tasks, { ...sessions, "claude:two": at(P, "Checkout") })).canonical, grouping.canonical);
  const { "claude:two": _absent, ...fewer } = sessions;
  assert.notEqual(read(saved(tasks, fewer)).canonical, grouping.canonical, "an absent key isn't an explicit Unassigned");
  // The limits are the engine's own.
  const { label, project, task, session } = GROUPING_LIMITS;
  assert.deepEqual(
    [label, label, project, task, session],
    [WORKSTREAM_LIMITS.name, WORKSTREAM_LIMITS.milestone, TASK_LIMITS.project, TASK_LIMITS.id, WORKSTREAM_LIMITS.session],
  );
});

test("a malformed, repeated or hostile entry is set aside and the rest stays useful; a source that can't be read is never an empty one", () => {
  const k = (id: string) => key({ project: P, id, createdAt: 1 });
  const fine = { stream: "Alpha", milestone: "" };
  const tasks: Array<[string, unknown, string?]> = [
    [k("ok"), fine],
    ["__proto__", fine, "key"],
    ["constructor", fine, "key"],
    [JSON.stringify([P, "text-time", "5"]), fine, "key"],
    [JSON.stringify([P, "two"]), fine, "key"],
    [JSON.stringify(["", "blank-project", 1]), fine, "key"],
    [k("spelled").replace(",", ", "), fine, "key"],
    [k("x".repeat(65)), fine, "key"],
    [k("no-milestone"), { stream: "Alpha" }, "malformed"],
    [k("more"), { ...fine, color: "red" }, "malformed"],
    [k("nothing"), null, "malformed"],
    [k("untrimmed"), { ...fine, stream: " Alpha" }, "label"],
    [k("long"), { ...fine, stream: "x".repeat(81) }, "label"],
    [k("lines"), { ...fine, milestone: "two\nlines" }, "label"],
    [k("twice"), fine, "repeated"],
    [k("twice"), { ...fine, stream: "Beta" }],
  ];
  const sessions: Array<[string, unknown, string?]> = [
    // A label is text, whatever it spells.
    ["claude:ok", at(P, "__proto__")],
    ["__proto__", "", "key"],
    ["claude:", "", "key"],
    ["claude:\ud800", "", "key"],
    ["claude:text", "Alpha", "target"],
    ["claude:three", JSON.stringify([P, "Alpha", "Beta"]), "target"],
    ["claude:null", JSON.stringify([null, "Alpha"]), "target"],
    ["claude:blank", at(P, ""), "label"],
    ["claude:number", 5, "malformed"],
    ["claude:twice", "", "repeated"],
    ["claude:twice", at(P, "Alpha")],
  ];
  const section = (entries: Array<[string, unknown, string?]>) => entries.map(([name, value]) => `${JSON.stringify(name)}:${JSON.stringify(value)}`).join(", ");
  const doubled = `${JSON.stringify(k("field"))}:{"stream":"Alpha","stream":"Beta","milestone":""}`;
  const grouping = read(`{ "tasks": {${section(tasks)}, ${doubled}}, "sessions": {${section(sessions)}}, "version": 2 }`);
  const flagged = (kind: string, entries: typeof tasks) => entries.flatMap(([name, , reason]) => (reason ? [JSON.stringify([kind, name, reason])] : []));
  const expected = [
    ...flagged("task", tasks),
    JSON.stringify(["task", k("field"), "repeated"]),
    ...flagged("session", sessions),
    '["field","version","malformed"]',
  ];
  assert.deepEqual(grouping.problems.map((p) => JSON.stringify([p.kind, p.key, p.reason])).sort(), expected.sort());
  assert.deepEqual([grouping.tasks.map((t) => t.id), grouping.sessions.map((s) => s.session)], [["ok"], ["claude:ok"]]);
  assert.deepEqual(grouping.groups, [
    { project: P, name: "Alpha" },
    { project: P, name: "__proto__" },
  ]);
  assert.equal(({} as Record<string, unknown>).stream, undefined);
  // What is set aside is no part of what the source says.
  assert.equal(grouping.canonical, read(saved([[{ project: P, id: "ok", createdAt: 1 }, "Alpha", ""]], { "claude:ok": at(P, "__proto__") })).canonical);

  // One section of another shape leaves the other.
  const half = read('{"tasks":[],"sessions":{"claude:one":""}}');
  assert.deepEqual([half.problems, half.sessions.length], [[{ kind: "field", key: "tasks", reason: "malformed" }], 1]);
  const many = Object.fromEntries(Array.from({ length: GROUPING_LIMITS.entries + 1 }, (_, i) => [`claude:${i}`, ""]));
  const refused: Array<[unknown, string]> = [
    [null, "absent"],
    [{ tasks: {}, sessions: {} }, "absent"],
    ...["", "{", "null", "[]", "{}", '"text"', '{"tasks":{},"tasks":{},"sessions":{}}'].map((raw): [unknown, string] => [raw, "unreadable"]),
    [" ".repeat(GROUPING_LIMITS.source + 1), "too-large"],
    [saved([], many), "too-large"],
  ];
  for (const [raw, reason] of refused) {
    const result = readBrowserGrouping(raw);
    assert.equal(!result.ok && result.reason, reason, String(raw).slice(0, 40));
  }
  assert.equal(read(saved([])).tasks.length, 0);
});

// ---- the ledger ----

test("migration 30 follows 29: a ledger at 29 upgrades with its organization as it was, and an interrupted upgrade changes nothing", () => {
  const through = (version: number) => MIGRATIONS.filter((m) => m.version <= version);
  const versions = MIGRATIONS.map((m) => m.version);
  assert.deepEqual([versions[versions.indexOf(30) - 1], versions.filter((v) => v === 30).length], [29, 1]);
  const adds = MIGRATIONS.find((m) => m.version === 30)!;
  const interrupted = {
    ...adds,
    up(db: Db) {
      adds.up(db);
      throw new Error("test interruption");
    },
  };
  const schema = (db: Db) => db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  const kept = (db: Db) => dump(db, (name) => !IMPORTS.includes(name));
  const fresh = openDb(":memory:", through(30));
  const db = openDb(":memory:", through(29));
  try {
    db.exec(`
      INSERT INTO sessions(key, agent, session_id, updated_at) VALUES ('claude:one', 'claude', 'one', 1);
      INSERT INTO workstreams(id, project, name, position, state, revision, created_at, updated_at) VALUES ('w-1', 'P', 'Before', 1, 'active', 1, 1, 1);
      INSERT INTO workstream_bindings(id, generation, workstream, project, root, identity, since, state, revision, bound_revision, bound_at)
        VALUES ('b', 1, 'w-1', 'P', 'P', 'identity', 1, 'active', 1, 1, 1);
      INSERT INTO workstream_session_matches VALUES ('claude:one', 'b', 1, 'w-1', 'P', 1, 1);
      UPDATE workstream_revision SET revision = 1;
    `);
    const before = kept(db);
    assert.throws(() => migrate(db, [interrupted]), /test interruption/);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 29);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE 'workstream_import%'").get()?.n, 0);
    assert.deepEqual(migrate(db, through(30)), [30]);
    assert.deepEqual(migrate(db, through(30)), []);
    assert.throws(() => migrate(db, through(29)), /newer than this Agent Connector/);
    assert.equal(kept(db), before);
    assert.deepEqual(schema(db), schema(fresh));
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    for (const table of IMPORTS) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);

    // Storage keeps a receipt as it was written, and maps a label only to an active workstream of its project.
    const sql = (text: string) => () => db.exec(text);
    const group = "INSERT INTO workstream_import_groups(receipt, project, name, outcome, workstream)";
    assert.throws(sql(`${group} VALUES ('r', 'P', 'Label', 'used', 'w-1')`), /active workstream/);
    assert.throws(sql("INSERT INTO workstream_import_entries VALUES ('r', 'session', 'claude:one', 'kept', NULL, NULL)"), /belongs to a receipt/);
    db.exec("INSERT INTO workstream_imports VALUES ('r', 'format', 'source', 'decisions', 1, 1, 1)");
    assert.throws(sql(`${group} VALUES ('r', 'Q', 'Label', 'used', 'w-1')`), /its own project/);
    assert.throws(sql(`${group} VALUES ('r', 'P', 'Label', 'skipped', 'w-1')`), /CHECK/);
    db.exec(`${group} VALUES ('r', 'P', 'Label', 'used', 'w-1')`);
    db.exec("INSERT INTO workstream_import_entries VALUES ('r', 'session', 'claude:one', 'kept', NULL, NULL)");
    for (const table of IMPORTS) assert.throws(sql(`DELETE FROM ${table}`), /is kept/);
    assert.throws(sql("UPDATE workstream_imports SET revision = 2"), /never changes/);
    assert.throws(sql("UPDATE workstream_import_groups SET workstream = NULL, outcome = 'skipped'"), /never changes/);
    assert.throws(sql("UPDATE workstream_import_entries SET outcome = 'same'"), /never changes/);
  } finally {
    db.close();
    fresh.close();
  }
});

// ---- preview and apply ----

test("a preview writes nothing, its confirmation lands whole, and nothing but the organization changes", () => {
  const s = setup();
  try {
    const [t1, t2, t0, tq] = [s.task("t1", P), s.task("t2", P), s.task("t0", null), s.task("tq", Q)];
    for (const one of ["claude:one", "claude:two", "codex:top"]) s.session(one);
    s.session("codex:child", "codex:top");
    const tasks: Array<[Named, string, string?]> = [
      [t1, "Quiet launch", "Private milestone"],
      [t2, "Task plan"],
      [t0, "Quiet launch"],
      [tq, "Quiet launch"],
      [{ ...t1, createdAt: t1.createdAt + 1 }, "Quiet launch"], // an earlier task of the same id
      [{ project: P, id: "missing", createdAt: 1 }, "Deleted work"],
      [{ ...tq, project: P }, "Quiet launch"],
    ];
    const sessions = {
      "claude:one": at(P, "Only sessions"),
      "claude:two": "",
      "codex:top": at(P, "Quiet launch"),
      "codex:child": at(P, "Quiet launch"),
      "claude:gone": at(P, "Quiet launch"),
      "junk kept in the browser": "junk value",
    };
    const source = saved(tasks, sessions);
    const others = everythingElse(s.db);
    const before = s.stored();

    const shown = s.preview(source);
    assert.equal(s.stored(), before);
    assert.deepEqual([shown.changed, shown.preview, shown.import?.at, shown.import?.revision], [false, true, null, null]);
    assert.deepEqual(groupsOf(shown), [
      ["Quiet launch", "created", null],
      ["Deleted work", "skipped", "nothing-to-place"],
      ["Only sessions", "created", null],
      ["Quiet launch", "created", null],
      ["Task plan", "created", null],
      ["Quiet launch", "created", null],
    ]);
    // One to be made has no id yet. The preview names it.
    assert.deepEqual([shown.import?.groups[0].workstream, shown.import?.groups[0].preview?.as], [null, "Quiet launch"]);
    const outcomes = [
      ["missing", "unavailable", "unknown-task"],
      ["t1", "placed", null],
      ["t1", "unavailable", "replaced-task"],
      ["t2", "placed", null],
      ["tq", "unavailable", "project-changed"],
      ["tq", "placed", null],
      ["t0", "placed", null],
      ["claude:gone", "unavailable", "unknown-session"],
      ["claude:one", "placed", null],
      ["claude:two", "placed", null],
      ["codex:child", "unavailable", "subordinate-session"],
      ["codex:top", "placed", null],
    ];
    assert.deepEqual(entriesOf(shown), outcomes);
    assert.deepEqual(shown.import?.problems, [{ kind: "session", key: "junk kept in the browser", reason: "key" }]);

    // It is written only as the confirmation of that preview.
    assert.equal(s.refuse(s.request(source)), "invalid");
    assert.equal(s.refuse({ ...s.request(source), fingerprint: "0".repeat(64) }), "preview-changed");
    const { done } = s.bring(source);
    assert.deepEqual([done.changed, s.revision(), s.changes()], [true, 1, 1]);
    assert.deepEqual([groupsOf(done), entriesOf(done), done.import?.problems], [groupsOf(shown), outcomes, shown.import?.problems]);
    const inProject = (project: string) => Object.fromEntries(done.snapshot.workstreams.filter((w) => w.project === project).map((w) => [w.name, w.id]));
    const [mine, loose, other] = [inProject(P), inProject(""), inProject(Q)];
    assert.deepEqual(
      [Object.keys(mine).sort(), Object.keys(loose), Object.keys(other)],
      [["Only sessions", "Quiet launch", "Task plan"], ["Quiet launch"], ["Quiet launch"]],
    );
    assert.deepEqual(s.tasksNow().sort(), [
      ["t0", loose["Quiet launch"], "Tasks"],
      ["t1", mine["Quiet launch"], "Private milestone"],
      ["t2", mine["Task plan"], "Tasks"],
      ["tq", other["Quiet launch"], "Tasks"],
    ]);
    assert.deepEqual(s.sessionsNow(), [
      ["claude:one", `workstream ${mine["Only sessions"]}`],
      ["claude:two", "unassigned"],
      ["codex:top", `workstream ${mine["Quiet launch"]}`],
    ]);

    // No task, session, claim, role, grant, message or billing record changed. The owner's act is recorded once,
    // without their words, and nothing that couldn't be read is stored anywhere.
    assert.equal(everythingElse(s.db), others);
    const audit = s.db.prepare("SELECT actor, action, outcome, reason FROM audit_log WHERE action LIKE 'workstream-%'").all();
    assert.deepEqual(
      audit.map((r) => ({ ...r })),
      [{ actor: '{"kind":"user"}', action: "workstream-import", outcome: "revision 1", reason: "5 workstreams, 4 tasks, 3 sessions" }],
    );
    assert.doesNotMatch(
      dump(s.db, () => true),
      /junk/,
    );

    // The same browser again finds everything where it put it: nothing moves, and no workstream is made twice.
    const again = s.bring(source);
    assert.deepEqual([again.done.changed, s.revision(), s.changes(), s.count("workstreams")], [false, 1, 1, 5]);
    assert.ok(again.done.import?.entries.every((e) => e.outcome === "same" || e.outcome === "unavailable"));
    // An import never clears: a source that says nothing of these leaves them.
    assert.equal(s.bring(saved([])).done.changed, false);
    assert.equal(s.tasksNow().length + s.sessionsNow().length, 7);
  } finally {
    s.done();
  }
});

test("a decision names exactly what the import holds and a target it may have, or the whole request is refused", () => {
  const s = setup();
  try {
    const [inP, inQ, old] = [s.create(P, "Taken"), s.create(Q, "Elsewhere"), s.create(P, "Old")];
    s.act("archive", { workstream: old });
    const t1 = s.task("t1", P);
    const source = saved([[t1, "Alpha"]], { "claude:one": "" });
    const refused = (decisions: unknown) => s.refuse({ ...s.request(source), decisions, preview: true });
    const group = { project: P, name: "Alpha" };
    const task = { project: P, id: "t1", createdAt: t1.createdAt };
    const invalid: unknown[] = [
      ...[null, [], { streams: [] }, { groups: {} }, { groups: [null] }],
      { groups: [{ ...group, name: "Beta", use: "skip" }] },
      {
        groups: [
          { ...group, use: "skip" },
          { ...group, use: "skip" },
        ],
      },
      ...[{}, { use: "merge" }, { use: "workstream" }, { use: "create", as: " " }, { use: "skip", as: "More" }].map((use) => ({
        groups: [{ ...group, ...use }],
      })),
      { tasks: [{ ...task, createdAt: task.createdAt + 1, use: "replace" }] },
      { tasks: [{ ...task, use: "skip" }] },
      { sessions: [{ session: "__proto__", use: "keep" }] },
      { sessions: [{ session: "claude:one", use: "replace", target: "" }] },
    ];
    for (const decisions of invalid) assert.equal(refused(decisions), "invalid", JSON.stringify(decisions));
    const to = (workstream: string) => ({ groups: [{ ...group, use: "workstream", workstream }] });
    assert.deepEqual([refused(to(inQ)), refused(to(old)), refused(to(randomUUID()))], ["other-project", "archived", "unknown-workstream"]);
    // A new one is named as none is or was: an archived one could not be restored under its own name otherwise.
    for (const as of ["Taken", "Old"]) assert.equal(refused({ groups: [{ ...group, use: "create", as }] }), "name-taken");
    assert.equal(s.refuse({ ...s.request(source), workstream: inP, preview: true }), "invalid");
    assert.equal(s.refuse({ ...s.request("not json"), preview: true }), "invalid");

    // What the owner decides is what happens: here a group to an existing workstream, and a session left as it is.
    s.session("claude:one");
    const { done } = s.bring(source, { groups: [{ ...group, use: "workstream", workstream: inP }], sessions: [{ session: "claude:one", use: "keep" }] });
    assert.deepEqual(entriesOf(done), [
      ["t1", "placed", null],
      ["claude:one", "skipped", "owner"],
    ]);
    assert.deepEqual([s.tasksNow(), s.sessionsNow()], [[["t1", inP, "Tasks"]], []]);
  } finally {
    s.done();
  }
});

// ---- conflicts ----

test("the engine's own placements stay by default: choices, cleared ones and verified matches are replaced only one by one", () => {
  const s = setup();
  try {
    const own = s.create(P, "Engine's");
    const [t1, t2, t3] = [s.task("t1", P), s.task("t2", P), s.task("t3", P)];
    const keys = ["claude:chosen", "claude:cleared", "claude:general", "claude:matched", "claude:there"];
    for (const one of keys) s.session(one);
    s.place(t1, own);
    s.place(t2, own);
    s.place(t2, null);
    s.choose("claude:chosen", { kind: "unassigned" });
    s.choose("claude:cleared", { kind: "unassigned" });
    s.choose("claude:cleared", { kind: "automatic" });
    s.choose("claude:general", { kind: "general", project: P });
    // Two sessions a bound checkout placed (W2).
    s.db.exec(`
      INSERT INTO workstream_bindings(id, generation, workstream, project, root, identity, since, state, revision, bound_revision, bound_at)
        VALUES ('b', 1, '${own}', '${P}', '${P}', 'identity', 1, 'active', 1, 1, 1);
      INSERT INTO workstream_session_matches VALUES ('claude:matched', 'b', 1, '${own}', '${P}', 1, 1), ('claude:there', 'b', 1, '${own}', '${P}', 1, 1);
    `);
    const sessions = Object.fromEntries(keys.map((one) => [one, at(P, one === "claude:there" ? "Mine" : "Alpha")]));
    const source = saved(
      [
        [t1, "Alpha"],
        [t2, "Alpha"],
        [t3, "Alpha"],
      ],
      sessions,
    );
    const mine = { project: P, name: "Mine", use: "workstream" as const, workstream: own };
    const kept = [
      ["t1", "kept", "engine-choice"],
      ["t2", "kept", "engine-cleared"],
      ["t3", "placed", null],
      ["claude:chosen", "kept", "engine-choice"],
      ["claude:cleared", "kept", "engine-cleared"],
      ["claude:general", "kept", "engine-choice"],
      ["claude:matched", "kept", "engine-match"],
      ["claude:there", "same", null],
    ];
    const first = s.bring(source, { groups: [mine] });
    assert.deepEqual(entriesOf(first.done), kept);
    // The preview says what the engine holds instead.
    const engine = first.shown.import!.entries.map((e) => (e.preview?.engine ? Object.values(e.preview.engine).join(" ") : null));
    assert.deepEqual(engine, [`${own} `, " ", null, "unassigned", null, `general ${P}`, `workstream ${own}`, `workstream ${own}`]);
    assert.deepEqual(s.sessionsNow(), [
      ["claude:chosen", "unassigned"],
      ["claude:general", `general ${P}`],
    ]);
    // A match is history whatever is imported, and one that agrees needs no choice of the owner's.
    const matches = dump(s.db, (name) => name === "workstream_session_matches" || name === "workstream_bindings");

    const replaced = s.bring(source, {
      tasks: [{ ...t1, use: "replace" }],
      sessions: [
        { session: "claude:matched", use: "replace" },
        { session: "claude:cleared", use: "replace" },
      ],
    });
    const alpha = s.named().Alpha;
    assert.deepEqual(
      entriesOf(replaced.done).filter(([, outcome]) => outcome === "placed"),
      [
        ["t1", "placed", "engine-choice"],
        ["claude:cleared", "placed", "engine-cleared"],
        ["claude:matched", "placed", "engine-match"],
      ],
    );
    assert.deepEqual(s.tasksNow().sort(), [
      ["t1", alpha, "Tasks"],
      ["t3", alpha, "Tasks"],
    ]);
    assert.equal(
      dump(s.db, (name) => name === "workstream_session_matches" || name === "workstream_bindings"),
      matches,
    );
    assert.equal(s.streams.snapshot().matches.find((m) => m.session === "claude:matched")?.applies, false);
  } finally {
    s.done();
  }
});

test("a label is never taken for a workstream of its name, nor revives or doubles an archived one, and a full project takes no more", () => {
  const s = setup();
  try {
    const [same, old] = [s.create(P, "Same"), s.create(P, "Old")];
    s.act("archive", { workstream: old });
    const [t1, t2, gone] = [s.task("t1", P), s.task("t2", P), s.task("gone", GONE)];
    const source = saved([
      [t1, "Same"],
      [t2, "Old"],
      [gone, "Removed"],
    ]);
    const shown = s.bring(source);
    assert.deepEqual(groupsOf(shown.done), [
      ["Old", "skipped", "archived"],
      ["Same", "skipped", "same-name"],
      ["Removed", "skipped", "unknown-project"],
    ]);
    assert.deepEqual(
      shown.shown.import?.groups.map((g) => [g.preview?.status, g.preview?.existing]),
      [
        ["archived", old],
        ["same-name", same],
        ["unavailable", null],
      ],
    );
    assert.ok(shown.done.import?.entries.every((e) => e.outcome === "skipped" && e.reason === "group"));
    assert.deepEqual([shown.done.changed, s.tasksNow(), s.count("workstreams")], [false, [], 2]);

    // The owner says: this one is that workstream, and the other is a new one.
    const { done } = s.bring(source, {
      groups: [
        { project: P, name: "Same", use: "workstream", workstream: same },
        { project: P, name: "Old", use: "create", as: "Old, from the browser" },
      ],
    });
    assert.deepEqual(groupsOf(done), [
      ["Old", "created", null],
      ["Same", "used", null],
      ["Removed", "skipped", "unknown-project"],
    ]);
    const made = s.named()["Old, from the browser"];
    assert.deepEqual(s.tasksNow().sort(), [
      ["t1", same, "Tasks"],
      ["t2", made, "Tasks"],
    ]);
    s.act("restore", { workstream: old });

    // A full project: a default leaves the group out, and asking for it is refused.
    const seed = s.db.prepare(
      "INSERT INTO workstreams(id, project, name, position, state, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, 1, 1)",
    );
    // Read before the transaction: a snapshot takes its own.
    const { revision, workstreams } = s.streams.snapshot();
    const active = workstreams.filter((w) => w.project === P && w.state === "active").length;
    s.db.exec("BEGIN");
    for (let i = active; i < WORKSTREAM_LIMITS.workstreams; i++) seed.run(randomUUID(), P, `Seeded ${i}`, i + 1000, revision);
    s.db.exec("COMMIT");
    const t3 = s.task("t3", P);
    const full = saved([[t3, "One more"]]);
    const left = s.preview(full);
    assert.deepEqual([groupsOf(left), entriesOf(left)], [[["One more", "skipped", "limit"]], [["t3", "skipped", "group"]]]);
    assert.equal(s.refuse({ ...s.request(full, { groups: [{ project: P, name: "One more", use: "create", as: "One more" }] }), preview: true }), "limit");
  } finally {
    s.done();
  }
});

test("a label keeps its workstream by id: through a rename, a name used again, an archive and a later explicit target", () => {
  const s = setup();
  try {
    const [t1, t2, t3, t4] = [s.task("t1", P), s.task("t2", P), s.task("t3", P), s.task("t4", P)];
    s.bring(saved([[t1, "Alpha"]]));
    const first = s.named().Alpha;
    s.act("rename", { workstream: first, name: "Renamed" });
    // Another browser's Alpha goes to the workstream it became, not to one that has its name now.
    const reused = s.create(P, "Alpha");
    const second = s.bring(saved([[t2, "Alpha"]]));
    assert.deepEqual(second.shown.import?.groups[0].preview, { status: "mapped", existing: first, sameName: reused, as: null });
    assert.deepEqual(second.done.import?.groups[0].workstream, first);
    // Archived, it takes nothing new, and the workstream of the same name isn't taken in its place.
    s.act("archive", { workstream: first });
    const associations = s.streams.snapshot().tasks;
    const third = s.bring(saved([[t3, "Alpha"]]));
    assert.deepEqual(groupsOf(third.done), [["Alpha", "skipped", "archived"]]);
    assert.deepEqual(s.streams.snapshot().tasks, associations);
    // An explicit target is the mapping from then on.
    s.bring(saved([[t3, "Alpha"]]), { groups: [{ project: P, name: "Alpha", use: "workstream", workstream: reused }] });
    assert.equal(s.bring(saved([[t4, "Alpha"]])).done.import?.groups[0].workstream, reused);
    assert.equal(s.count("workstreams"), 2);
  } finally {
    s.done();
  }
});

// ---- tasks and sessions as they are when it is written ----

test("a preview is of these tasks and sessions as they are: one edited, moved or owned since is refused, and a project left and come back to is the owner's to confirm", () => {
  const s = setup();
  try {
    const [t1, t2, late] = [s.task("t1", P), s.task("t2", P), s.task("late", null)];
    s.session("claude:one");
    const source = saved(
      [
        [t1, "Alpha"],
        [t2, "Alpha"],
      ],
      { "claude:one": at(P, "Alpha") },
    );
    const asked = s.request(source);
    const confirmed = () => ({ ...asked, fingerprint: s.streams.apply({ ...asked, preview: true }).fingerprint });
    // Editing a task, or learning that a session works for another, takes no organization revision.
    let write = confirmed();
    s.edit("t2", { title: "Edited" });
    assert.equal(s.refuse(write), "preview-changed");
    write = confirmed();
    s.db.exec("UPDATE sessions SET parent = 'claude:other' WHERE key = 'claude:one'");
    assert.equal(s.refuse(write), "preview-changed");
    write = confirmed();
    s.edit("t1", { project: Q });
    s.edit("t1", { project: P });
    assert.equal(s.refuse(write), "preview-changed");
    assert.deepEqual([s.revision(), s.count("workstreams"), s.count("workstream_imports")], [0, 0, 0]);

    // t1 has the key the browser names again. Whether the placement is from before it left can't be known.
    const { done } = s.bring(source);
    assert.deepEqual(entriesOf(done), [
      ["t1", "kept", "left-project"],
      ["t2", "placed", null],
      ["claude:one", "unavailable", "subordinate-session"],
    ]);
    s.bring(source, { tasks: [{ ...t1, use: "replace" }] });
    assert.deepEqual(
      s.tasksNow().map(([id]) => id),
      ["t1", "t2"],
    );
    // A placement made by an import ends as any other does when the task leaves its project, and isn't replayed.
    s.edit("t1", { project: Q });
    assert.deepEqual(entriesOf(s.preview(source))[0], ["t1", "unavailable", "project-changed"]);
    s.edit("t1", { project: P });
    assert.deepEqual(entriesOf(s.bring(source).done)[0], ["t1", "kept", "left-project"]);
    assert.deepEqual(
      s.tasksNow().map(([id]) => id),
      ["t2"],
    );
    // A task given its first project later was never in this one before: the key can only be from now.
    s.edit("late", { project: P });
    assert.deepEqual(entriesOf(s.preview(saved([[{ ...late, project: P }, "Alpha"]]))), [["late", "placed", null]]);
  } finally {
    s.done();
  }
});

// ---- other windows ----

test("two browsers that disagree: one import wins, the other's preview is stale, and its conflicts keep the engine until the owner says", () => {
  const s = setup();
  const otherDb = openDb(s.file);
  const other = new Workstreams(otherDb, { ...s.deps, onChange: undefined });
  try {
    const [t1, t2] = [s.task("t1", P), s.task("t2", P)];
    s.session("claude:one");
    const one = saved([[t1, "Alpha", "First"]], { "claude:one": "" });
    const two = saved(
      [
        [t1, "Beta"],
        [t2, "Alpha"],
      ],
      { "claude:one": at(P, "Beta") },
    );
    const asked = [s.request(one), s.request(two)];
    const [first, second] = asked.map((a) => ({ ...a, fingerprint: s.streams.apply({ ...a, preview: true }).fingerprint }));
    const done = s.streams.apply(first);
    assert.equal(done.changed, true);
    assert.equal(s.refuse(second), "stale");
    // A browser that says the same and confirmed the same preview is answered what the first one did.
    const before = s.stored();
    assert.deepEqual(other.apply(first).import, done.import);
    assert.equal(s.stored(), before);

    const again = s.bring(two);
    const alpha = s.named().Alpha;
    assert.deepEqual(groupsOf(again.done), [
      ["Alpha", "used", null],
      ["Beta", "skipped", "nothing-to-place"],
    ]);
    assert.deepEqual(entriesOf(again.done), [
      ["t1", "kept", "engine-choice"],
      ["t2", "placed", null],
      ["claude:one", "kept", "engine-choice"],
    ]);
    assert.deepEqual(s.tasksNow().sort(), [
      ["t1", alpha, "First"],
      ["t2", alpha, "Tasks"],
    ]);
    assert.deepEqual(s.sessionsNow(), [["claude:one", "unassigned"]]);
    s.bring(two, { tasks: [{ ...t1, use: "replace" }] });
    assert.deepEqual(s.tasksNow().sort()[0], ["t1", s.named().Beta, "Tasks"]);
  } finally {
    otherDb.close();
    s.done();
  }
});

test("an import sent again after a rename, a move and a clear answers its receipt, and a new preview of it undoes none of them", () => {
  const s = setup();
  const otherDb = openDb(s.file);
  const other = new Workstreams(otherDb, { ...s.deps, onChange: undefined });
  try {
    const [t1, t2] = [s.task("t1", P), s.task("t2", P)];
    s.session("claude:one");
    const source = saved(
      [
        [t1, "Alpha"],
        [t2, "Alpha"],
      ],
      { "claude:one": at(P, "Alpha") },
    );
    const { write, done } = s.bring(source);
    const alpha = s.named().Alpha;
    s.act("rename", { workstream: alpha, name: "Renamed" });
    const elsewhere = s.create(P, "Elsewhere");
    s.place(t1, elsewhere);
    s.place(t2, null);
    s.choose("claude:one", { kind: "automatic" });

    // From this window and another one, over another connection: the recorded result, with the organization as it is.
    const before = s.stored();
    for (const window of [s.streams, other]) {
      const repeated = window.apply(write);
      assert.deepEqual([repeated.changed, repeated.import, repeated.snapshot.revision], [false, done.import, s.revision()]);
    }
    assert.equal(s.stored(), before);
    assert.deepEqual([done.import?.revision, done.import?.entries.map((e) => e.workstream)], [1, [alpha, alpha, alpha]]);
    // Its fingerprint answers only its own request.
    assert.equal(s.refuse({ ...write, source: saved([[t1, "Other"]]) }), "stale");
    assert.equal(s.refuse({ ...write, decisions: { tasks: [{ ...t1, use: "replace" }] } }), "stale");
    assert.equal(s.refuse({ ...write, expectedRevision: s.revision() }), "preview-changed");

    // Asked for afresh: the label is known by id, and each newer act of the owner's stays.
    const again = s.bring(source);
    assert.deepEqual(groupsOf(again.done), [["Alpha", "used", null]]);
    assert.deepEqual(entriesOf(again.done), [
      ["t1", "kept", "engine-choice"],
      ["t2", "kept", "engine-cleared"],
      ["claude:one", "kept", "engine-cleared"],
    ]);
    assert.deepEqual([again.done.changed, s.count("workstreams"), s.tasksNow(), s.sessionsNow()], [false, 2, [["t1", elsewhere, ""]], []]);
    // It moved nothing, so it took no revision. It is recorded, and repeated, all the same.
    assert.deepEqual([again.done.import?.revision, s.count("workstream_imports")], [s.revision(), 2]);
    s.act("rename", { workstream: alpha, name: "Renamed again" });
    assert.deepEqual(s.streams.apply(again.write).import, again.done.import);
  } finally {
    otherDb.close();
    s.done();
  }
});

test("a label sent to A, B, A and B from two windows goes to B: each change of mapping alone takes a revision, and no earlier receipt answers for it", () => {
  const s = setup();
  const otherDb = openDb(s.file);
  const other = new Workstreams(otherDb, s.deps);
  try {
    const [a, b] = [s.create(P, "A"), s.create(P, "B")];
    for (const one of ["claude:one", "claude:two"]) s.session(one);
    s.choose("claude:one", { kind: "unassigned" });
    const source = saved([], { "claude:one": at(P, "Label") });
    const to = (workstream: string): WorkstreamImportDecisions => ({ groups: [{ project: P, name: "Label", use: "workstream", workstream }] });
    const start = [s.revision(), s.changes()];
    const placed = s.sessionsNow();

    const made = [a, b, a, b].map((target, i) => {
      const window = i % 2 ? other : s.streams;
      const asked = s.request(source, to(target));
      const write = { ...asked, fingerprint: window.apply({ ...asked, preview: true }).fingerprint };
      const done = window.apply(write);
      assert.deepEqual([done.changed, done.import?.groups[0].workstream, done.import?.revision], [true, target, start[0] + i + 1]);
      assert.deepEqual(entriesOf(done), [["claude:one", "kept", "engine-choice"]]);
      assert.deepEqual([s.revision(), s.changes(), s.count("workstream_imports")], [start[0] + i + 1, start[1] + i + 1, i + 1]);
      return { write, done };
    });
    assert.deepEqual(s.sessionsNow(), placed);
    const audit = s.db.prepare("SELECT reason FROM audit_log WHERE action = 'workstream-import'").all();
    assert.deepEqual(
      audit.map((r) => r.reason),
      Array(4).fill("0 workstreams, 0 tasks, 0 sessions, 1 mapping"),
    );

    // Each confirmation sent again answers its own receipt, and changes no mapping back.
    const before = s.stored();
    for (const { write, done } of made)
      for (const window of [s.streams, other]) {
        const repeated = window.apply(write);
        assert.deepEqual([repeated.changed, repeated.import], [false, done.import]);
      }
    assert.equal(s.stored(), before);

    // The same target again, by default or named, and a label skipped: the mapping stays, so nothing changed.
    const now = [s.revision(), s.changes()];
    const skip: WorkstreamImportDecisions = { groups: [{ project: P, name: "Label", use: "skip" }] };
    for (const decisions of [undefined, to(b), skip]) assert.equal(s.bring(source, decisions).done.changed, false);
    assert.deepEqual([s.revision(), s.changes(), s.count("workstream_imports")], [...now, 7]);

    // What the label is for: another session that has it goes where the owner last said.
    s.bring(saved([], { "claude:two": at(P, "Label") }));
    assert.deepEqual(s.sessionsNow(), [
      ["claude:one", "unassigned"],
      ["claude:two", `workstream ${b}`],
    ]);
  } finally {
    otherDb.close();
    s.done();
  }
});

test("a preview from before a label went from A to B and back is stale, and can't send it elsewhere", () => {
  const s = setup();
  const otherDb = openDb(s.file);
  const other = new Workstreams(otherDb, s.deps);
  try {
    const [a, b, c] = [s.create(P, "A"), s.create(P, "B"), s.create(P, "C")];
    s.session("claude:one");
    s.choose("claude:one", { kind: "unassigned" });
    const source = saved([], { "claude:one": at(P, "Label") });
    const to = (workstream: string): WorkstreamImportDecisions => ({ groups: [{ project: P, name: "Label", use: "workstream", workstream }] });
    s.bring(source, to(a));
    const asked = s.request(source, to(c));
    const delayed = { ...asked, fingerprint: other.apply({ ...asked, preview: true }).fingerprint };
    s.bring(source, to(b));
    s.bring(source, to(a));
    const before = s.stored();
    assert.throws(
      () => other.apply(delayed),
      (error) => error instanceof WorkstreamError && error.code === "stale",
    );
    assert.equal(s.stored(), before);
    assert.equal(s.preview(source).import?.groups[0].workstream, a);
  } finally {
    otherDb.close();
    s.done();
  }
});

test("an import interrupted at its last record leaves nothing behind, and the same confirmation lands afterwards", () => {
  const s = setup();
  try {
    const t1 = s.task("t1", P);
    s.session("claude:one");
    const asked = s.request(saved([[t1, "Alpha"]], { "claude:one": at(P, "Beta") }));
    const write = { ...asked, fingerprint: s.streams.apply({ ...asked, preview: true }).fingerprint };
    const before = s.stored();
    // The sessions' receipts are written last, after every workstream, placement and mapping.
    s.db.exec(`
      CREATE TRIGGER interrupted BEFORE INSERT ON workstream_import_entries WHEN NEW.kind = 'session'
      BEGIN SELECT RAISE(ABORT, 'test interruption'); END`);
    assert.throws(() => s.streams.apply(write), /test interruption/);
    assert.equal(s.stored(), before);
    assert.equal(s.db.isTransaction, false);
    s.db.exec("DROP TRIGGER interrupted");
    const done = s.streams.apply(write);
    assert.deepEqual([done.changed, s.revision(), s.changes(), s.count("workstreams"), s.count("workstream_imports")], [true, 1, 1, 2, 1]);
  } finally {
    s.done();
  }
});
