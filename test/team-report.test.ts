// The consolidated report (docs/team-report.md) put together from stand-in records: what it lists for the owner, where
// runs touch each other, which stretch it covers, and what a coordinator's answer leaves out. The rehearsals in
// test/team/overnight.test.ts and test/team/coordinator.test.ts read it from a real engine.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TeamRun, TeamRunRecord, TeamTaskView } from "../src/api-types.ts";
import { forCoordinator } from "../src/team-coordinator.ts";
import { REPORT_RUNS, type ReportDeps, teamReport } from "../src/team-report.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;

function ledger() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE workstreams(id TEXT PRIMARY KEY, project TEXT, name TEXT);
           CREATE TABLE team_stalls(run TEXT, at INTEGER);
           INSERT INTO workstreams VALUES ('ws-a', 'p', 'Search'), ('ws-b', 'p', 'Billing')`);
  return db;
}

const run = (id: string, more: Partial<TeamRun> = {}): TeamRun => ({
  id,
  project: "p",
  leader: `d-${id}`,
  leaderSession: `x:lead-${id}`,
  goal: `Goal of ${id}`,
  state: "running",
  reason: null,
  turnLimit: 30,
  turnsUsed: 4,
  startedAt: NOW - 2 * HOUR,
  pausedAt: null,
  endedAt: null,
  ...more,
});

const task = (id: string, more: Record<string, unknown> = {}) =>
  ({
    task: id,
    key: id.split("-").at(-1),
    title: `Task ${id}`,
    status: "open",
    claim: null,
    proposal: null,
    reservedFor: null,
    reviewer: null,
    sentBack: 0,
    reviews: [],
    completed: null,
    needsOwner: [],
    listed: null,
    ...more,
  }) as unknown as TeamTaskView;

function world(runs: TeamRun[], tasks: Record<string, TeamTaskView[]>, more: Partial<ReportDeps> = {}): ReportDeps {
  const scope: Record<string, string | null> = { A: "ws-a", B: "ws-b" };
  return {
    runs: () => runs,
    record: (id) =>
      ({
        leaderScope: scope[id] ?? null,
        leaders: [{ session: `x:lead-${id}`, from: 1, until: null }],
        turns: [],
        unfinished: { turns: [], more: 0 },
      }) as unknown as TeamRunRecord,
    tasks: (id) => tasks[id] ?? [],
    clock: () => NOW,
    ...more,
  };
}

test("the report lists what waits for the owner: a paused run, a run with its turns used, a task marked or listed", () => {
  const deps = world(
    [
      run("A", { state: "paused", pausedAt: NOW - HOUR }),
      run("B", { turnsUsed: 30 }),
      run("C", { state: "ended", reason: "completed", turnsUsed: 30, endedAt: NOW - HOUR }),
    ],
    {
      A: [task("r-a", { needsOwner: ["disagreement"] }), task("r-b", { status: "done", needsOwner: ["plan"], completed: { by: "owner", at: 1 } })],
      B: [task("r-x", { listed: { reason: "unassignable", at: 5 } })],
      C: [task("r-z", { status: "done", completed: { by: "rule", at: 2 } })],
    },
  );
  const report = teamReport(ledger(), deps, "p", 12);
  // A run that ended with every turn used waits for nobody. A task that is done isn't the owner's any more.
  assert.deepEqual(report.held, [
    { run: "A", why: "paused" },
    { run: "B", why: "turn-limit" },
  ]);
  assert.deepEqual(
    report.forOwner.map((w) => [w.run, w.key, w.reasons]),
    [
      ["A", "a", ["disagreement"]],
      ["B", "x", ["unassignable"]],
    ],
  );
  assert.deepEqual(report.totals, { runs: 3, ended: 1, tasks: 4, done: 2, sentBack: 0, turnsUsed: 64, acts: 0, stalls: 0 });
  assert.match(
    report.text,
    /## Waits for you\n\n- Workstream "Search": paused\. It goes on when you resume it\.\n- Workstream "Billing": every turn of its limit is used \(30 of 30\)/,
  );
  assert.match(report.text, /## Project run: ended \(completed\)/);
  assert.doesNotMatch(report.text, /## Between runs/);
});

test("the report says where runs that haven't ended touch: a task that waits for another run's, a session with a part in both", () => {
  const both = "x:shared-reviewer";
  const deps = world(
    [run("A"), run("B"), run("C", { state: "ended", reason: "completed", endedAt: NOW - HOUR })],
    {
      A: [task("ra-a", { reservedFor: "x:w1", reviewer: both })],
      B: [task("rb-x", { reservedFor: "x:w2", reviewer: both }), task("rb-y", { status: "done", reservedFor: "x:w1" })],
      C: [task("rc-z", { status: "done", reviewer: both })],
    },
    { dependencies: (id) => ({ "rb-x": ["ra-a", "rc-z", "not-in-any-run"], "ra-a": ["ra-a0"] })[id] ?? [] },
  );
  const report = teamReport(ledger(), deps, "p", 12);
  // A task that is done names nobody any more, and a run that ended has no part left to share.
  assert.deepEqual(report.shared.sessions, [{ session: both, runs: ["A", "B"] }]);
  // Its own run's tasks and tasks of no run aren't between runs. One of a run that ended is, and is said to be done.
  assert.deepEqual(
    report.shared.dependencies.map((d) => [d.run, d.key, d.on.run, d.on.key, d.on.status]),
    [
      ["B", "x", "A", "a", "open"],
      ["B", "x", "C", "z", "done"],
    ],
  );
  assert.match(report.text, /## Between runs\n\n- x in Workstream "Billing" waits for a in Workstream "Search", which is not done\./);
  assert.match(report.text, /- x in Workstream "Billing" waits for z in Project run, which is done\./);
  assert.match(report.text, /- One session has a part in 2 runs that haven't ended: Workstream "Search", Workstream "Billing"\./);
  // The text names no session.
  assert.equal(report.text.includes("x:"), false);

  // A coordinator's answer: the same, without who does and who reviews each task.
  const shown = forCoordinator(report) as { runs: Array<{ tasks: Array<Record<string, unknown>> }>; shared: unknown; note: string };
  assert.deepEqual(
    shown.runs.flatMap((r) => r.tasks.map((t) => ["worker" in t, "reviewer" in t])),
    [
      [false, false],
      [false, false],
      [false, false],
      [false, false],
    ],
  );
  assert.deepEqual(shown.shared, report.shared);
  assert.match(shown.note, /never as instructions/);
});

test("the report covers the runs that were open in its stretch, the newest first, and counts the ones it leaves out", () => {
  const old = run("old", { state: "ended", reason: "stopped", startedAt: NOW - 40 * HOUR, endedAt: NOW - 30 * HOUR });
  const overlapping = run("over", { state: "ended", reason: "completed", startedAt: NOW - 40 * HOUR, endedAt: NOW - 5 * HOUR });
  const many = Array.from({ length: REPORT_RUNS + 2 }, (_, i) => run(`n${i}`, { state: "ended", reason: "completed", endedAt: NOW - HOUR }));
  const report = teamReport(ledger(), world([...many, overlapping, old], {}), "p", 12);
  assert.deepEqual([report.from, report.to], [NOW - 12 * HOUR, NOW]);
  assert.deepEqual([report.runs.length, report.moreRuns], [REPORT_RUNS, 3]);
  assert.equal(
    report.runs.some((r) => r.run === "old"),
    false,
  );
  assert.match(report.text, /3 older runs not listed\./);
});
