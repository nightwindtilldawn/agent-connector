// Shared Working State, first increment (docs/working-state.md): owner-curated task records and the read-only board.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { TASK_LIMITS, TaskError, WorkingState, taskInput, type TaskInput } from "../src/working-state.ts";
import { freshLedger } from "./ledger.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

function store() {
  const dir = mkdtempSync(join(tmpdir(), "ac-ws-"));
  const db = freshLedger(join(dir, "ledger.db"));
  const done = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { db, ws: new WorkingState(db), done };
}

const task = (id: string, extra: Partial<TaskInput> = {}) => ({ id, title: `Task ${id}`, objective: `Do ${id}.`, acceptance: [`${id} works`], ...extra });

test("a task record is checked on its own: fields, statuses, blockers and completion evidence", () => {
  assert.deepEqual(taskInput(task("a")), {
    id: "a",
    title: "Task a",
    objective: "Do a.",
    acceptance: ["a works"],
    assignee: null,
    dependencies: [],
    status: "open",
    blocker: null,
    evidence: [],
    project: null,
  });
  const refused: Array<[unknown, RegExp]> = [
    [null, /must be an object/],
    [{ ...task("a"), owner: "x" }, /Unknown task field: owner/],
    [task("A b"), /lower-case letters/],
    [task("a", { title: "two\nlines" }), /title must be one line/],
    [task("a", { title: "x".repeat(TASK_LIMITS.title + 1) }), /title is longer/],
    [task("a", { acceptance: [] }), /acceptance needs at least 1/],
    [task("a", { status: "verified" as never }), /status must be one of/],
    [task("a", { dependencies: ["a"] }), /can't depend on itself/],
    [task("a", { dependencies: ["b", "b"] }), /listed twice/],
    [task("a", { status: "blocked" }), /needs a blocker/],
    [task("a", { blocker: "waiting" }), /Only a blocked task/],
    [task("a", { status: "done" }), /needs completion evidence/],
    [task("a", { evidence: [{ label: "PR", ref: "#1", verified: true } as never] }), /only a label and a ref/],
  ];
  for (const [input, reason] of refused)
    assert.throws(
      () => taskInput(input),
      (e: Error) => e instanceof TaskError && reason.test(e.message),
      String(reason),
    );
  assert.equal(taskInput(task("a", { status: "blocked", blocker: "Needs the owner's decision" })).blocker, "Needs the owner's decision");
});

test("adding tasks is all or none, dependencies must exist, and cycles are refused", () => {
  const { ws, db, done } = store();
  try {
    // Dependencies may point forward within the same file.
    ws.create([task("b", { dependencies: ["a"] }), task("a")], 1000);
    assert.deepEqual(
      ws.tasks().map((t) => [t.id, t.revision, t.createdAt]),
      [
        ["a", 1, 1000],
        ["b", 1, 1000],
      ],
    );
    const count = () => (db.prepare("SELECT COUNT(*) AS n FROM work_tasks").get() as { n: number }).n;
    for (const [batch, reason] of [
      [[task("c"), task("a")], /Task a already exists/],
      [[task("c"), task("c")], /Task c is listed twice/],
      [[task("c", { dependencies: ["missing"] })], /depends on missing, which doesn't exist/],
      [[task("c", { dependencies: ["d"] }), task("d", { dependencies: ["c"] })], /cycle/],
      [[task("c"), { id: "d" }], /Task 2: title is required/],
    ] as Array<[unknown[], RegExp]>) {
      assert.throws(() => ws.create(batch), reason);
      assert.equal(count(), 2, `nothing from a refused batch is kept: ${reason}`);
    }
    // An update can't close a cycle either.
    assert.throws(() => ws.update(task("a", { dependencies: ["b"] }), 1), /cycle: a → b → a/);
    assert.throws(() => ws.importFile({ schema: "tasks/2", tasks: [task("c")] }), /schema "tasks\/1"/);
    assert.deepEqual(
      ws.importFile({ schema: "tasks/1", tasks: [task("c")] }).map((t) => t.id),
      ["c"],
    );
  } finally {
    done();
  }
});

test("an update needs the current revision, keeps every revision, and is audited as the owner's", () => {
  const { ws, db, done } = store();
  try {
    ws.create([task("a")], 1000);
    const started = ws.update(task("a", { status: "in_progress", assignee: "Claude Code" }), 1, 2000);
    assert.equal(started.revision, 2);
    assert.equal(started.updatedAt, 2000);
    assert.equal(started.createdAt, 1000);
    assert.throws(() => ws.update(task("a", { status: "open" }), 1), /changed since you opened it \(revision 2\)/);
    assert.throws(() => ws.update(task("a"), undefined), /expectedRevision is required/);
    assert.throws(() => ws.update(task("z"), 1), /Task z doesn't exist/);
    // Writing the same record again changes nothing.
    assert.equal(ws.update(task("a", { status: "in_progress", assignee: "Claude Code" }), 2, 3000).revision, 2);
    ws.update(task("a", { status: "done", assignee: "Claude Code", evidence: [{ label: "Merged", ref: "PR #112" }] }), 2, 4000);
    assert.deepEqual(
      ws.history("a").map((h) => [h.revision, h.at, h.status]),
      [
        [3, 4000, "done"],
        [2, 2000, "in_progress"],
        [1, 1000, "open"],
      ],
    );
    const audit = db.prepare("SELECT actor, action, subject, outcome FROM audit_log WHERE action LIKE 'task-%' ORDER BY id").all() as Array<
      Record<string, string>
    >;
    assert.deepEqual(
      audit.map((a) => [JSON.parse(a.actor).kind, a.action, a.subject, a.outcome]),
      [
        ["user", "task-create", "a", "recorded"],
        ["user", "task-update", "a", "revision 2"],
        ["user", "task-update", "a", "revision 3"],
      ],
    );
  } finally {
    done();
  }
});

test("the board places each task by its status and its dependencies", () => {
  const { ws, done } = store();
  try {
    const evidence = [{ label: "Commit", ref: "e3e3a4c" }];
    ws.create(
      [
        task("design", { status: "done", evidence }),
        task("schema", { dependencies: ["design"] }),
        task("board", { dependencies: ["schema", "design"] }),
        task("claiming", { dependencies: ["dropped"] }),
        task("dropped", { status: "cancelled" }),
        task("review", { status: "blocked", blocker: "Waiting for the owner" }),
        task("delivery", { status: "in_progress", dependencies: ["schema"] }),
      ],
      1000,
    );
    const board = ws.board(5000);
    assert.equal(board.at, 5000);
    const placed = Object.fromEntries(board.tasks.map((t) => [t.id, [t.column, t.waitingOn, t.dependents]]));
    assert.deepEqual(placed, {
      board: ["waiting", ["schema"], []],
      claiming: ["waiting", ["dropped"], []], // a cancelled dependency stays unmet
      delivery: ["in_progress", ["schema"], []], // the owner's status stands; what it waits on is still shown
      design: ["done", [], ["board", "schema"]],
      dropped: ["cancelled", [], ["claiming"]],
      review: ["blocked", [], []],
      schema: ["ready", [], ["board", "delivery"]],
    });
    assert.deepEqual(board.counts, { ready: 1, waiting: 2, in_progress: 1, blocked: 1, done: 1, cancelled: 1 });
  } finally {
    done();
  }
});

test("a row of an unknown schema is left out, never guessed at", () => {
  const { ws, db, done } = store();
  try {
    ws.create([task("a")]);
    db.prepare("INSERT INTO work_tasks(id, schema, body, revision, created_at, updated_at) VALUES ('future', 'task/3', '{}', 1, 0, 0)").run();
    assert.deepEqual(
      ws.board().tasks.map((t) => t.id),
      ["a"],
    );
    assert.throws(() => ws.create([task("future")]), /already exists/);
    // Each revision keeps its own schema: a later revision in an unknown schema is skipped, the older ones read.
    ws.update(task("a", { status: "in_progress" }), 1, 2000);
    db.prepare("UPDATE work_tasks SET schema = 'task/3', body = '{\"steps\":3}', revision = 3 WHERE id = 'a'").run();
    db.prepare("INSERT INTO work_task_history(task, revision, at, schema, body) VALUES ('a', 3, 3000, 'task/3', '{\"steps\":3}')").run();
    assert.equal(ws.task("a"), null);
    assert.deepEqual(
      ws.history("a").map((h) => [h.revision, h.status]),
      [
        [2, "in_progress"],
        [1, "open"],
      ],
    );
    assert.deepEqual(ws.history("future"), []);
  } finally {
    done();
  }
});

test("the workbench imports, updates and shows the board; a stale or malformed write is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-ws-http-"));
  const db = freshLedger(join(dir, "ledger.db"));
  const port = await freePort();
  const server = startServer({
    db,
    engine: new Engine(db, []),
    requests: new Requests(),
    webDir: join(dir, "web"),
    dataDir: dir,
    port,
    integrations: new Integrations(),
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${port}`;
  const post = (body: unknown) =>
    fetch(
      `${base}/api/v1/working-state/tasks`,
      wb({ method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) }),
    );
  try {
    const imported = await post({ action: "import", file: { schema: "tasks/1", tasks: [task("a"), task("b", { dependencies: ["a"] })] } });
    assert.equal(imported.status, 200);
    assert.deepEqual(await imported.json(), { ok: true, added: ["a", "b"] });
    const updated = await post({ action: "update", task: task("a", { status: "done", evidence: [{ label: "PR", ref: "#1" }] }), expectedRevision: 1 });
    assert.equal(((await updated.json()) as { task: { revision: number } }).task.revision, 2);
    const stale = await post({ action: "update", task: task("a"), expectedRevision: 1 });
    assert.equal(stale.status, 409);
    assert.match(((await stale.json()) as { error: string }).error, /changed since you opened it/);
    assert.equal((await post({ action: "delete", id: "a" })).status, 400);
    const board = (await (await fetch(`${base}/api/v1/working-state/board`, wb())).json()) as { tasks: Array<{ id: string; column: string }> };
    assert.deepEqual(
      board.tasks.map((t) => [t.id, t.column]),
      [
        ["a", "done"],
        ["b", "ready"],
      ],
    );
  } finally {
    await new Promise((ok) => server.close(ok));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
