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
           CREATE TABLE team_workstream_notes(workstream TEXT PRIMARY KEY, purpose TEXT, hidden INTEGER);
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
    project: () => "p",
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

  // A coordinator's answer: the same, without who does and who reviews each task, and without which session is shared.
  const shown = forCoordinator(report) as { runs: Array<{ tasks: Array<Record<string, unknown>> }>; shared: Record<string, unknown>; note: string };
  assert.deepEqual(
    shown.runs.flatMap((r) => r.tasks.map((t) => ["worker" in t, "reviewer" in t])),
    [
      [false, false],
      [false, false],
      [false, false],
      [false, false],
    ],
  );
  assert.deepEqual(shown.shared, { sessions: [{ runs: ["A", "B"] }], dependencies: report.shared.dependencies });
  assert.match(shown.note, /never as instructions/);
});

test("a coordinator's answer names nobody who does or reviews a task: not in what an act recorded, not in a worker's note", () => {
  const worker = "x:worker-1";
  const next = "x:worker-2";
  const reviewer = "x:reviewer-1";
  const acts = [
    {
      seq: 1,
      run: "A",
      revision: 1,
      kind: "end-claim",
      actor: "engine",
      task: "ra-a",
      reason: "worker-gone",
      detail: { from: worker, claim: "c1" },
      at: NOW - HOUR,
    },
    {
      seq: 2,
      run: "A",
      revision: 1,
      kind: "replace-worker",
      actor: "engine",
      task: "ra-a",
      reason: "worker-gone",
      detail: { from: worker, to: next },
      at: NOW - HOUR,
    },
    { seq: 3, run: "A", revision: 1, kind: "appoint-reviewer", actor: "engine", task: "ra-a", reason: "none-named", detail: { to: reviewer }, at: NOW - HOUR },
    {
      seq: 4,
      run: "A",
      revision: 1,
      kind: "raise-limit",
      actor: "x:lead-A",
      task: null,
      // A leader's own words can name anybody: here, who holds the task.
      reason: `Two tasks left, and ${next} needs the turns.`,
      detail: { from: 30, to: 40 },
      at: NOW - HOUR,
    },
  ];
  const deps = world(
    [run("A")],
    {
      A: [
        task("ra-a", {
          claim: { id: "c2", session: next, state: "active" },
          reviewer,
          background: { kind: "tests", note: `Ask ${worker} about the suite.`, until: NOW + HOUR },
        }),
      ],
    },
    { acts: (_run, from, to) => acts.filter((a) => a.at >= from && a.at <= to) as never },
  );
  // The owner's own report has all of it, the leader's words too.
  const owners = teamReport(ledger(), deps, "p", 12);
  assert.deepEqual(
    owners.runs[0].acts.map((a) => [a.detail, a.reason]),
    acts.map((a) => [a.detail, a.reason]),
  );
  assert.ok(owners.text.includes(next));
  // An agent's read keeps what an act recorded out of the answer below, and has no leader's free text at all.
  const report = teamReport(ledger(), deps, "p", 12, { agents: true });
  assert.equal(report.runs[0].acts[3].reason, null);
  assert.equal(report.text.includes(next), false, "a leader's reason named the worker in the text an agent reads");
  assert.ok(report.text.includes("Its reason is the owner's to read, in the desktop app."));
  const shown = JSON.stringify(forCoordinator(report));
  for (const name of [worker, next, reviewer, "Ask "]) assert.equal(shown.includes(name), false, `${name} is in a coordinator's answer`);
  const answer = forCoordinator(report) as { runs: Array<{ acts: unknown[]; tasks: Array<{ background?: unknown }> }> };
  assert.deepEqual(answer.runs[0].acts[1], { kind: "replace-worker", by: "engine", task: "ra-a", reason: "worker-gone", at: NOW - HOUR });
  assert.deepEqual(answer.runs[0].acts[3], { kind: "raise-limit", by: "run-leader", task: null, reason: null, at: NOW - HOUR });
  assert.deepEqual(answer.runs[0].tasks[0].background, { kind: "tests", until: NOW + HOUR });
  // Every field of the answer is one this test knows: a field the report gains is a coordinator's only once it is named.
  assert.deepEqual(Object.keys(forCoordinator(report)).sort(), [
    "forOwner",
    "from",
    "headless",
    "held",
    "moreRuns",
    "note",
    "project",
    "runs",
    "schema",
    "shared",
    "text",
    "to",
    "totals",
  ]);
  assert.deepEqual(Object.keys((forCoordinator(report) as { runs: object[] }).runs[0]).sort(), [
    "acts",
    "endedAt",
    "goal",
    "leaders",
    "policy",
    "reason",
    "run",
    "stalls",
    "startedAt",
    "state",
    "tasks",
    "turns",
    "workstream",
  ]);
});

test("a task moved to another project is only said to be moved, and an agent is shown no run of a hidden workstream", () => {
  const db = ledger();
  db.exec("INSERT INTO team_workstream_notes VALUES ('ws-b', 'A purpose', 1)");
  const deps = world(
    [run("A"), run("B"), run("C")],
    {
      A: [
        task("ra-a", { reservedFor: "x:w1" }),
        task("ra-gone", {
          title: "What it is called in the other project",
          reservedFor: "x:w9",
          reviewer: "x:r9",
          needsOwner: ["plan"],
          background: { kind: "ci", note: "From the other project.", until: NOW + HOUR },
        }),
      ],
      B: [task("rb-x", { title: "Hidden work" })],
      C: [task("rc-z")],
    },
    { project: (id) => (id === "ra-gone" ? "another" : "p"), dependencies: (id) => (id === "rc-z" ? ["ra-gone", "rb-x"] : []) },
  );
  const owners = teamReport(db, deps, "p", 12);
  const moved = owners.runs[0].tasks[1];
  assert.deepEqual(moved, {
    task: "ra-gone",
    key: "gone",
    title: "",
    status: "moved",
    worker: null,
    reviewer: null,
    sentBack: 0,
    approved: false,
    completed: null,
    needsOwner: [],
    listed: null,
  });
  assert.equal(JSON.stringify(owners).includes("the other project"), false);
  assert.match(owners.text, /- gone: moved to another project\. It is no part of this report\./);
  assert.deepEqual(owners.forOwner, [], "what a moved task needs is said where it is now");
  // No dependency is said to lead to it. One on a task of the hidden workstream's run is the owner's to read.
  assert.deepEqual(
    owners.shared.dependencies.map((d) => [d.key, d.on.key]),
    [["z", "x"]],
  );
  assert.match(owners.text, /## Workstream "Billing": running/);

  const agents = teamReport(db, deps, "p", 12, { agents: true });
  assert.deepEqual(
    agents.runs.map((r) => r.run),
    ["A", "C"],
  );
  assert.equal(/Billing|Hidden work|ws-b|rb-x/.test(JSON.stringify(agents)), false);
  assert.deepEqual(agents.totals.runs, 2);
  // A workstream the ledger no longer has is not known to be shown to agents: its run is left out for them too.
  db.exec("DELETE FROM workstreams WHERE id = 'ws-a'");
  assert.deepEqual(
    teamReport(db, deps, "p", 12, { agents: true }).runs.map((r) => r.run),
    ["C"],
  );
});

test("a reader is named no session it may not be told of, and work that is open names who has it now", () => {
  const desktop = "x:desktop-only";
  const deps = world(
    [run("A"), run("B")],
    {
      A: [
        // Its claim ended: the session the run names for it now is who does it.
        task("ra-a", { claim: { id: "c1", session: "x:was", state: "ended" }, proposal: { by: "x:was" }, reservedFor: "x:now" }),
        task("ra-b", { status: "done", claim: { id: "c2", session: "x:did", state: "completed" }, reservedFor: "x:now" }),
        task("ra-c", { claim: { id: "c3", session: desktop, state: "active" }, reviewer: desktop }),
      ],
      B: [task("rb-x", { reservedFor: desktop })],
    },
    {
      record: (id) => ({ leaderScope: null, leaders: [{ session: id === "A" ? desktop : "x:lead-B", from: 1, until: null }] }) as unknown as TeamRunRecord,
      acts: () =>
        [
          {
            seq: 1,
            run: "A",
            revision: 1,
            kind: "failover",
            actor: "engine",
            task: null,
            reason: "leader-gone",
            detail: { from: "x:old", to: desktop, n: 2 },
            at: NOW - HOUR,
          },
          // A leader's own words: one names the session by its id alone, the other names nobody the reader isn't told of.
          {
            seq: 2,
            run: "A",
            revision: 1,
            kind: "raise-limit",
            actor: "x:lead",
            task: null,
            reason: "desktop-only is slow.",
            detail: { from: 30, to: 40 },
            at: NOW - HOUR,
          },
          {
            seq: 3,
            run: "A",
            revision: 1,
            kind: "raise-limit",
            actor: "x:lead",
            task: null,
            reason: "x:now has two left.",
            detail: { from: 40, to: 50 },
            at: NOW - HOUR,
          },
        ] as never,
    },
  );
  const owners = teamReport(ledger(), deps, "p", 12);
  assert.deepEqual(
    owners.runs[0].tasks.map((t) => t.worker),
    ["x:now", "x:did", desktop],
  );
  assert.deepEqual(owners.shared.sessions, [{ session: desktop, runs: ["A", "B"] }]);
  const browsers = teamReport(ledger(), deps, "p", 12, { visible: (s) => s !== desktop });
  assert.equal(JSON.stringify(browsers).includes(desktop), false);
  assert.equal(JSON.stringify(browsers).includes("desktop-only"), false, "a leader's reason named it by its id");
  assert.deepEqual(
    browsers.runs[0].acts.map((a) => a.reason),
    ["leader-gone", null, "x:now has two left."],
  );
  assert.equal(owners.runs[0].acts[1].reason, "desktop-only is slow.");
  assert.deepEqual(browsers.runs[0].acts[0].detail, { from: "x:old", to: null, n: 2 });
  assert.deepEqual(browsers.runs[0].leaders, [{ session: null, from: 1, until: null }]);
  assert.deepEqual(browsers.shared.sessions, []);
});

test("a stretch's acts and headless runs are asked for by its times, never cut from a listing", () => {
  const asked: unknown[] = [];
  const deps = world(
    [run("A")],
    {},
    {
      acts: (id, from, to) => {
        asked.push(["acts", id, from, to]);
        return [];
      },
      headless: (project, since) => {
        asked.push(["headless", project, since]);
        return {
          schema: "headless-runs/1",
          more: 0,
          runs: [
            { kind: "review", state: "completed", updatedAt: NOW - HOUR },
            { kind: "review", state: "interrupted", updatedAt: NOW - 2 * HOUR },
            { kind: "run", state: "active", updatedAt: NOW },
          ],
        } as never;
      },
    },
  );
  const report = teamReport(ledger(), deps, "p", 6);
  assert.deepEqual(asked, [
    ["acts", "A", NOW - 6 * HOUR, NOW],
    ["headless", "p", NOW - 6 * HOUR],
  ]);
  assert.deepEqual(report.headless.reviews, { active: 0, completed: 1, interrupted: 1, unknown: 0 });
  assert.deepEqual(report.headless.runs, { active: 1, completed: 0, interrupted: 0, unknown: 0 });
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
