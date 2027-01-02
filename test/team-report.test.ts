// The consolidated report (docs/team-report.md) put together from stand-in records: what it lists for the owner, where
// runs touch each other, which stretch it covers, and what a coordinator's answer leaves out. The rehearsals in
// test/team/overnight.test.ts and test/team/coordinator.test.ts read it from a real engine.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { OvernightLine, OvernightReadiness, TeamRun, TeamRunRecord, TeamTaskView } from "../src/api-types.ts";
import { forCoordinator } from "../src/team-coordinator.ts";
import { NOT_ADOPTED, REPORT_RUNS, type ReportDeps, stopsNow, teamReport } from "../src/team-report.ts";
import { findingsOf } from "../src/team-review-history.ts";
import { tokensBetween, unfinishedCounts } from "../src/turn-records.ts";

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
      B: [
        task("r-x", { listed: { reason: "unassignable", at: 5 } }),
        task("r-y", { listed: { reason: "rule-cannot-complete", at: 6, last: "criterion-not-met" } }),
        // What a worker said last, and no more: no agent's words, and nothing the engine names as the cause.
        task("r-w", { listed: { reason: "claim-released", at: 7, last: "claimed" } }),
      ],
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
      ["B", "y", ["rule-cannot-complete (criterion-not-met)"]],
      ["B", "w", ["claim-released"]],
    ],
  );
  const listed = report.runs.find((r) => r.run === "B")!.tasks.map((t) => (t as { listed: unknown }).listed);
  assert.deepEqual(listed, [
    { reason: "unassignable", at: 5 },
    { reason: "rule-cannot-complete", at: 6, why: "criterion-not-met" },
    { reason: "claim-released", at: 7 },
  ]);
  assert.match(report.text, /listed: rule-cannot-complete \(criterion-not-met\)/);
  assert.deepEqual(report.totals, { runs: 3, ended: 1, tasks: 6, done: 2, sentBack: 0, turnsUsed: 64, acts: 0, stalls: 0 });
  assert.match(
    report.text,
    /## Waits for you\n\n- Workstream "Search": paused\. It goes on when you resume it\.\n- Workstream "Billing": every turn of its limit is used \(30 of 30\)/,
  );
  assert.match(report.text, /## Project run: ended \(completed\)/);
  assert.doesNotMatch(report.text, /## Between runs/);
});

test("a task the run's leader asked to adopt and the engine left where it is waits for the owner in the report, and an agent's report says nothing of it", () => {
  const adoption = (outcome: "adopted" | "left", id: string, waits: boolean, reasons: string[] = []) => ({
    ...{ outcome, task: id, title: `Task ${id}`, session: "x:lead-A", revision: 2, at: NOW - HOUR, reasons, waits },
  });
  const deps = world(
    [run("A"), run("B")],
    { A: [task("r-a")] },
    {
      autonomy: (id) =>
        ({
          adoptions:
            id === "A"
              ? [
                  adoption("adopted", "t-in", false),
                  adoption("left", "t-out", true, ["changes-requested", "holder-outside"]),
                  adoption("left", "t-over", false, ["held"]),
                ]
              : [],
        }) as unknown as ReturnType<NonNullable<ReportDeps["autonomy"]>>,
      acts: () => [],
    },
  );
  const report = teamReport(ledger(), deps, "p", 12);
  // Only what still waits: not what was adopted, and not a question that ended by itself.
  assert.deepEqual(report.forOwner, [{ run: "A", task: "t-out", key: NOT_ADOPTED, title: "Task t-out", reasons: ["changes-requested", "holder-outside"] }]);
  assert.match(report.text, /## Waits for you\n\n- not adopted "Task t-out": changes requested, holder outside\n/);
  const agents = teamReport(ledger(), deps, "p", 12, { agents: true });
  assert.deepEqual(agents.forOwner, []);
  assert.doesNotMatch(agents.text, /not adopted/);
});

test("a goal the project's coordinator wrote is told as the coordinator's words, in the fields and in the text, and never as the owner's", () => {
  // Two open runs, one by each author, and two that ended in the stretch: a run's past is told like its present.
  const ended = { state: "ended", reason: "completed", endedAt: NOW - HOUR } as const;
  const base = world([run("A"), run("B"), run("C", ended), run("D", ended)], {});
  const theirs = ["B", "D"];
  const deps: ReportDeps = { ...base, record: (id) => ({ ...base.record(id), goalBy: theirs.includes(id) ? "delegated" : "owner" }) };
  const report = teamReport(ledger(), deps, "p", 12);
  const authors = [
    ["A", "owner"],
    ["B", "delegated"],
    ["C", "owner"],
    ["D", "delegated"],
  ];
  assert.deepEqual(report.runs.map((r) => [r.run, r.goalBy]).sort(), authors);
  // A coordinator that reads the report is told the same of each run, in the fields and in the text it is given.
  const read = forCoordinator(report, { agents: () => ["x"], known: () => false }) as { runs: Array<{ run: string; goalBy: string }>; text: string };
  assert.deepEqual(read.runs.map((r) => [r.run, r.goalBy]).sort(), authors);
  for (const text of [report.text, read.text])
    for (const [id, by] of authors) {
      const [said, never] =
        by === "owner"
          ? ["Goal (the owner's words)", "Goal (the project coordinator's words, under its authority)"]
          : ["Goal (the project coordinator's words, under its authority)", "Goal (the owner's words)"];
      assert.equal(text.includes(`${said}: "Goal of ${id}"`), true, `${id}, ${by}`);
      assert.equal(text.includes(`${never}: "Goal of ${id}"`), false, `${id}, ${by}`);
    }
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

test("a wait on a task of a run that goes no further by itself is said as that: paused, ended, or out of turns", () => {
  const deps = world(
    [run("A"), run("B", { state: "paused" }), run("C", { state: "ended", reason: "stopped", endedAt: NOW - HOUR }), run("D", { turnsUsed: 30 }), run("E")],
    { A: [task("ra-a")], B: [task("rb-b")], C: [task("rc-c"), task("rc-done", { status: "done" })], D: [task("rd-d")], E: [task("re-e")] },
    { dependencies: (id) => ({ "ra-a": ["rb-b", "rc-c", "rc-done", "rd-d", "re-e"] })[id] ?? [] },
  );
  const report = teamReport(ledger(), deps, "p", 12);
  assert.deepEqual(
    report.shared.dependencies.map((d) => [d.on.run, d.on.status, d.on.stopped]),
    [
      ["B", "open", "paused"],
      ["C", "open", "ended"],
      // What is done holds nobody, whatever became of its run.
      ["C", "done", undefined],
      ["D", "open", "turn-limit"],
      // A run that goes on is only a wait.
      ["E", "open", undefined],
    ],
  );
  assert.match(report.text, /waits for b in [^\n]+, which is not done, and that run is paused\./);
  assert.match(report.text, /waits for c in [^\n]+, which is not done, and that run has ended\./);
  assert.match(report.text, /waits for d in [^\n]+, which is not done, and that run has used every turn of its limit\./);
  assert.match(report.text, /waits for e in [^\n]+, which is not done\./);
});

test("finished work names the session whose proposal was confirmed, and a leader the owner removed has no part in its run", () => {
  const done = (id: string, more: Record<string, unknown>) => task(id, { status: "done", completed: { by: "owner", at: NOW - HOUR }, ...more });
  const tasks = {
    A: [
      // Marked done by the owner's hand: a claim that was revoked and a session it was only reserved for didn't finish it.
      done("ra-hand", { claim: { id: "c1", session: "x:revoked", state: "revoked" }, reservedFor: "x:named" }),
      // A proposal that was declined finished nothing either.
      done("ra-declined", { claim: { id: "c2", session: "x:w2", state: "released" }, proposal: { id: "p2", by: "x:w2", state: "declined" } }),
      // The confirmed proposal's holder did it, whoever the run names for it now.
      done("ra-rule", { proposal: { id: "p3", by: "x:w3", state: "confirmed" }, reservedFor: "x:later" }),
    ],
  };
  const report = teamReport(ledger(), world([run("A")], tasks), "p", 12);
  assert.deepEqual(
    report.runs[0].tasks.map((t) => [t.key, t.worker]),
    [
      ["hand", null],
      ["declined", null],
      ["rule", "x:w3"],
    ],
  );
  // The engine's own source is asked by task and by run: what was confirmed before the task was this run's, or in
  // another project, is not this run's doing. The engine's real source is rehearsed in test/team/coordinator.test.ts.
  const asked: string[][] = [];
  const sourced = teamReport(
    ledger(),
    world([run("A")], tasks, {
      doneBy: (id, of) => {
        asked.push([id, of]);
        return id === "ra-hand" ? null : "x:confirmed-here";
      },
    }),
    "p",
    12,
  );
  assert.deepEqual(asked, [
    ["ra-hand", "A"],
    ["ra-declined", "A"],
    ["ra-rule", "A"],
  ]);
  assert.deepEqual(
    sourced.runs[0].tasks.map((t) => t.worker),
    [null, "x:confirmed-here", "x:confirmed-here"],
  );

  // Run A's leader was removed and nobody leads it. The same session works in run B: one part, so nothing is shared.
  const removed = world([run("A"), run("B")], { A: [task("ra-a")], B: [task("rb-x", { reservedFor: "x:lead-A" })] });
  const record = removed.record;
  removed.record = (id) => {
    const r = record(id);
    return id === "A" ? ({ ...r, leaders: [{ session: "x:lead-A", from: 1, until: NOW - HOUR }] } as typeof r) : r;
  };
  assert.deepEqual(teamReport(ledger(), removed, "p", 12).shared.sessions, []);
  // While it still led run A, it had a part in both.
  const leading = world([run("A"), run("B")], { A: [task("ra-a")], B: [task("rb-x", { reservedFor: "x:lead-A" })] });
  assert.deepEqual(teamReport(ledger(), leading, "p", 12).shared.sessions, [{ session: "x:lead-A", runs: ["A", "B"] }]);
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
      task: "ra-a",
      reason: "worker-gone",
      detail: { from: worker, to: next },
      at: NOW - HOUR,
    },
    { seq: 3, run: "A", revision: 1, kind: "appoint-reviewer", task: "ra-a", reason: "none-named", detail: { to: reviewer }, at: NOW - HOUR },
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
  // The owner's own report has all of it.
  const owners = teamReport(ledger(), deps, "p", 12);
  assert.deepEqual(
    owners.runs[0].acts.map((a) => [a.detail, a.reason]),
    acts.map((a) => [a.detail, a.reason]),
  );
  // An agent's read keeps what an act recorded out of the answer below. Its text names nobody: an act's line is the
  // engine's own words, and no agent's text is a reason.
  const report = teamReport(ledger(), deps, "p", 12, { agents: true });
  for (const name of [worker, next, reviewer]) assert.equal(report.text.includes(name), false, `${name} is in the text an agent reads`);
  const shown = JSON.stringify(forCoordinator(report));
  for (const name of [worker, next, reviewer, "Ask "]) assert.equal(shown.includes(name), false, `${name} is in a coordinator's answer`);
  const answer = forCoordinator(report) as { runs: Array<{ acts: unknown[]; tasks: Array<{ background?: unknown }> }> };
  assert.deepEqual(answer.runs[0].acts[1], { kind: "replace-worker", task: "ra-a", reason: "worker-gone", at: NOW - HOUR });
  assert.deepEqual(answer.runs[0].tasks[0].background, { kind: "tests", until: NOW + HOUR });
  // People write too. The owner's goal names the worker, a leader's title names the one named instead inside a longer
  // word, and a title waits for the owner with a session only the ledger knows. A coordinator reads "a session" for
  // each, in the fields and in the text. A host with a port stays. The run's leader is named where the report says
  // who leads, and nowhere else: a title that says the leader has a task tells a coordinator nothing of who has it.
  const outside = "x:worker-9";
  const written = world([run("A", { goal: `Have ${worker} finish. Ask x:lead-A, or https://x:8080 if stuck.` })], {
    A: [
      task("ra-a", { title: `Wait for ref_${next}`, claim: { id: "c2", session: next, state: "active" }, reviewer }),
      task("ra-b", { title: `Hand to ${outside}`, needsOwner: ["plan"] }),
      task("ra-c", { title: "Assigned to x:lead-A" }),
    ],
  });
  const full = teamReport(ledger(), written, "p", 12, { agents: true });
  const keys = { agents: () => ["x"], known: (key: string) => key === worker || key === outside };
  const read = forCoordinator(full, keys) as {
    runs: Array<{ goal: string; leaders: Array<{ session: string }>; tasks: Array<{ title: string }> }>;
    forOwner: Array<{ title: string }>;
    text: string;
  };
  assert.deepEqual(
    [read.runs[0].goal, read.runs[0].tasks.map((t) => t.title), read.forOwner.map((w) => w.title), read.runs[0].leaders[0].session],
    [
      "Have a session finish. Ask a session, or https://x:8080 if stuck.",
      ["Wait for ref_a session", "Hand to a session", "Assigned to a session"],
      ["Hand to a session"],
      "x:lead-A",
    ],
  );
  for (const name of [worker, next, reviewer, outside]) assert.equal(JSON.stringify(read).includes(name), false, `${name} is in a coordinator's answer`);
  // The text is written from what the fields say, so it has nothing they don't: the leader is in neither sentence.
  assert.match(read.text, /Goal \(the owner's words\): "Have a session finish\. Ask a session, or https:\/\/x:8080 if stuck\."/);
  assert.match(read.text, /- b "Hand to a session": waits for you: plan/);
  assert.equal(read.text.includes("x:lead-A"), false);
  assert.equal(JSON.stringify(read).split("x:lead-A").length - 1, 1, "the leader is named once, where the report says who leads");
  // Without the keys (a test of something else) the same answer is as the fields alone leave it.
  assert.equal((forCoordinator(full) as typeof read).runs[0].goal, written.runs("p")[0].goal);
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
    "goalBy",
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
        task("ra-b", {
          status: "done",
          claim: { id: "c2", session: "x:did", state: "completed" },
          proposal: { id: "p2", by: "x:did", state: "confirmed" },
          reservedFor: "x:now",
        }),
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
            task: null,
            reason: "leader-gone",
            detail: { from: "x:old", to: desktop, n: 2 },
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
  assert.equal(JSON.stringify(browsers).includes("desktop-only"), false, "it is named by its id alone nowhere either");
  assert.deepEqual(
    browsers.runs[0].acts.map((a) => a.reason),
    ["leader-gone"],
  );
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

test("an agent's report counts no headless run of a workstream hidden from agents, and the owner's counts them all", () => {
  const db = ledger();
  db.exec("INSERT INTO team_workstream_notes VALUES ('ws-b', 'A purpose', 1)");
  const headless = () =>
    ({
      schema: "headless-runs/1",
      more: 0,
      runs: [
        { kind: "review", state: "completed", updatedAt: NOW - HOUR, workstream: "ws-a" },
        { kind: "review", state: "interrupted", updatedAt: NOW - HOUR, workstream: "ws-b" },
        { kind: "run", state: "active", updatedAt: NOW - HOUR, workstream: "ws-b" },
        // In no workstream: the project's own. In one the ledger no longer has: not known to be shown to agents.
        { kind: "run", state: "completed", updatedAt: NOW - HOUR, workstream: null },
        { kind: "run", state: "unknown", updatedAt: NOW - HOUR, workstream: "ws-gone" },
        // Last written to after the stretch ended, and before it began: neither is part of what happened in it.
        { kind: "review", state: "active", updatedAt: NOW + HOUR, workstream: "ws-a" },
        { kind: "review", state: "completed", updatedAt: NOW - 7 * HOUR, workstream: "ws-a" },
        // Its place couldn't be read (a chat its client archived): it may be in a hidden workstream, so no agent's.
        { session: "x:archived", kind: "run", state: "interrupted", updatedAt: NOW - HOUR, workstream: null },
      ],
      unplaced: ["x:archived"],
    }) as never;
  const deps = world([run("A")], {}, { headless });
  const owners = teamReport(db, deps, "p", 6);
  assert.deepEqual(owners.headless, {
    reviews: { active: 0, completed: 1, interrupted: 1, unknown: 0 },
    runs: { active: 1, completed: 1, interrupted: 1, unknown: 1 },
  });
  const agents = teamReport(db, deps, "p", 6, { agents: true });
  assert.deepEqual(agents.headless, {
    reviews: { active: 0, completed: 1, interrupted: 0, unknown: 0 },
    runs: { active: 0, completed: 1, interrupted: 0, unknown: 0 },
  });
  assert.match(agents.text, /1 completed, 0 active, 0 interrupted, 0 unknown\./);
  assert.match(owners.text, /1 completed, 0 active, 1 interrupted, 0 unknown\./);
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

// ---- what else stops a run now ----

const stop = (id: string, says: string, more: Partial<OvernightLine> = {}): OvernightLine => ({
  id,
  part: "run",
  when: "now",
  says,
  can: "Look.",
  leader: false,
  ...more,
});

test("what stops a run now waits for the owner in the unattended check's own words, and nothing is only said where the check found nothing", () => {
  const runs = [run("A"), run("B"), run("C"), run("D", { state: "ended", endedAt: NOW - HOUR })];
  const lines: Record<string, OvernightLine[] | null> = {
    A: [
      stop("everything-paused", "You paused everything."),
      stop("plan-waits", "A plan waits."),
      stop("prompt-waits", "This session's own client waits for your answer to a prompt.", { part: "sessions", session: "x:lead-A" }),
      // Said by the report's own lists and by the run's policy line: not said twice.
      stop("run-paused", "paused-again"),
      stop("turn-limit", "limit-again", { part: "turns" }),
      stop("task-waits", "task-again", { part: "tasks", keys: ["a"] }),
      stop("policy-none", "policy-again", { part: "policy" }),
    ],
    B: [
      stop("everything-paused", "You paused everything."),
      stop("wake-uncertain", "It may not have arrived.", { part: "sessions", keys: ["x", "y"], session: "x:b" }),
    ],
    C: null,
  };
  const report = teamReport(ledger(), world(runs, {}, { stops: (id) => lines[id] ?? null }), "p", 12);
  assert.deepEqual([report.held, report.forOwner], [[], []], "no task and no pause of a run: what waits is all in the check");
  assert.deepEqual(
    report.stops!.map((s) => [s.run, s.lines?.map((l) => l.id) ?? null]),
    [
      ["A", ["everything-paused", "plan-waits", "prompt-waits"]],
      ["B", ["everything-paused", "wake-uncertain"]],
      ["C", null],
    ],
  );
  const section = report.text.slice(report.text.indexOf("## Waits for you"), report.text.indexOf("\n## Workstream"));
  assert.equal(
    section.trim(),
    [
      "## Waits for you",
      "",
      '- Workstream "Search", Workstream "Billing": You paused everything. Look.',
      '- Workstream "Search": A plan waits. Look.',
      '- Workstream "Search", x:lead-A: This session\'s own client waits for your answer to a prompt. Look.',
      '- Workstream "Billing", x, y, x:b: It may not have arrived. Look.',
      "- Project run: whether something else stops it now couldn't be read.",
    ].join("\n"),
  );
  assert.doesNotMatch(report.text, /again/);
  // The check read, and nothing found: that is when nothing waits.
  const clear = teamReport(ledger(), world([run("A")], {}, { stops: () => [] }), "p", 12);
  assert.match(clear.text, /## Waits for you\n\nNothing\.\n/);
  // An agent is told of none of it, and not that nothing waits either.
  const agents = teamReport(ledger(), world(runs, {}, { stops: (id) => lines[id] ?? null }), "p", 12, { agents: true });
  assert.equal(agents.stops, null);
  assert.match(
    agents.text,
    /## Waits for you\n\nNo run that is paused or out of turns, and no task\. What else stops a run now is in the owner's own report only\.\n/,
  );
  assert.doesNotMatch(JSON.stringify(agents), /A plan waits|You paused everything/);
  assert.doesNotMatch(agents.text, /Nothing\./);
});

test("the check is asked for each open run, and one that fails or never answers is not read as nothing", async () => {
  const check = (lines: OvernightLine[]) => ({ lines }) as unknown as OvernightReadiness;
  const asked: string[] = [];
  const stops = await stopsNow(
    [run("A"), run("B", { state: "paused" }), run("C"), run("D"), run("E", { state: "ended" })],
    (id) => {
      asked.push(id);
      if (id === "A") return Promise.resolve(check([stop("plan-waits", "A plan waits."), stop("policy-ends", "Later.", { when: "at" })]));
      if (id === "B") return Promise.resolve(check([]));
      if (id === "C") return Promise.reject(new Error("unread"));
      return new Promise(() => {});
    },
    1,
  );
  assert.deepEqual(asked, ["A", "B", "C", "D"]);
  assert.deepEqual(
    [...stops].map(([id, lines]) => [id, lines?.map((l) => l.id) ?? null]),
    [
      ["A", ["plan-waits"]],
      ["B", []],
      ["C", null],
      ["D", null],
    ],
  );
});

// ---- what the night cost and turned up ----

test("the report says which turns didn't finish, what its sessions reported to have used, and what became of each review's findings", () => {
  const sessions = { now: ["x:lead-A", "y:b"], earlier: ["z:c"] };
  const asked: unknown[] = [];
  const more: Partial<ReportDeps> = {
    record: () =>
      ({
        leaderScope: "ws-a",
        leaders: [{ session: "x:lead-A", from: 1, until: null }],
        turns: [],
        unfinished: { turns: [], more: 0 },
        sessions,
      }) as unknown as TeamRunRecord,
    findings: (id) => (id === "r-a" ? { raised: 5, closed: 3, dismissed: 1 } : null),
    unfinished: (...args) => {
      asked.push(args);
      return { error: 2, "usage-limit": 1 };
    },
    tokens: (...args) => {
      asked.push(args);
      return [
        { agent: "x", sessions: 2, unmeasured: 1, input: 1_200_000, cached: 30, output: 4 },
        { agent: "y", sessions: 1, unmeasured: 1, input: 0, cached: 0, output: 0 },
      ];
    },
  };
  // The run began inside the stretch and ended before its end: what its sessions did outside that time isn't its own.
  const deps = world([run("A", { state: "ended", reason: "completed", endedAt: NOW - HOUR })], { A: [task("r-a", { sentBack: 2 }), task("r-b")] }, more);
  const report = teamReport(ledger(), deps, "p", 12);
  assert.deepEqual(asked, [
    [["x:lead-A", "y:b", "z:c"], NOW - 2 * HOUR, NOW - HOUR],
    [["x:lead-A", "y:b", "z:c"], NOW - 2 * HOUR, NOW - HOUR],
  ]);
  assert.match(report.text, /\nTurns of its sessions that didn't finish: 2 ended with an error, 1 stopped at a usage limit\.\n/);
  assert.match(
    report.text,
    /\nTokens its sessions reported, all their work in this time counted: x 1,200,000 input, 30 cached input and 4 output, and not known for 1 more session; y not known\.\n/,
  );
  assert.match(report.text, /- a "Task r-a": open, sent back 2 times, 5 blocking findings raised, 3 closed, 1 dismissed by an arbiter, 1 open\n/);
  assert.match(report.text, /- b "Task r-b": open\n/);
  // What work cost is the owner's to know. A coordinator is told of the turns and the findings.
  const agents = teamReport(ledger(), deps, "p", 12, { agents: true });
  assert.equal(agents.runs[0]!.tokens, undefined);
  assert.doesNotMatch(agents.text, /Tokens/);
  const told = forCoordinator(agents) as { runs: Array<{ unfinished: unknown; tasks: Array<{ findings?: unknown }> }> };
  assert.deepEqual(
    [told.runs[0]!.unfinished, told.runs[0]!.tasks[0]!.findings],
    [
      { error: 2, "usage-limit": 1 },
      { raised: 5, closed: 3, dismissed: 1 },
    ],
  );
});

test("findings are followed through a task's verdicts by what they name, and one raised again is neither new nor closed", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE team_arbitrations(task TEXT, review TEXT, state TEXT, ruling TEXT, summary TEXT, asked_at INTEGER, ended_at INTEGER)");
  const verdict = (id: string, found: Array<[criterion: number | undefined, blocking?: boolean]> | null) => ({
    id,
    review: JSON.stringify({
      schema: "review/1",
      verdict: found ? "changes-requested" : "approved",
      findings: (found ?? []).map(([criterion, blocking = true]) => ({ blocking, text: "t", ...(criterion !== undefined && { criterion }) })),
    }),
  });
  assert.equal(findingsOf(db, "t", []), null);
  assert.equal(findingsOf(db, "t", [verdict("v1", [[0, false]]), verdict("v2", null)]), null, "a remark blocks nothing and isn't counted");
  // Three raised. The next verdict has one of them still, and a new one: a change request that names none says nothing.
  const rounds = [verdict("v1", [[0], [0], [undefined]]), verdict("v2", [[0], [2], [1, false]]), verdict("v3", [])];
  assert.deepEqual(findingsOf(db, "t", rounds), { raised: 4, closed: 2, dismissed: 0 });
  // An arbiter dismisses one of the two that are open, by its place in the verdict.
  db.prepare("INSERT INTO team_arbitrations VALUES ('t', 'v2', 'ruled', ?, NULL, 1, 2)").run(
    JSON.stringify([
      { finding: 0, ruling: "upheld", evidence: null },
      { finding: 1, ruling: "dismissed", evidence: "e" },
    ]),
  );
  assert.deepEqual(findingsOf(db, "t", rounds), { raised: 4, closed: 2, dismissed: 1 });
  // An approval closes what is left.
  assert.deepEqual(findingsOf(db, "t", [...rounds, verdict("v4", null)]), { raised: 4, closed: 3, dismissed: 1 });
});

test("turns that didn't finish are all counted, and an agent whose sessions reported nothing is not known, never zero", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE turn_records(session TEXT, started_at INTEGER, ended_at INTEGER, ended TEXT);
           CREATE TABLE events(session TEXT, at INTEGER, input INTEGER, cache_write INTEGER, cache_read INTEGER, output INTEGER);
           INSERT INTO turn_records VALUES ('x:a', 10, 20, 'error'), ('x:a', 30, 40, 'error'), ('x:a', 41, 45, 'finished'), ('x:b', 30, 35, 'usage-limit'),
             ('x:b', 1, 5, 'error'), ('y:c', 30, NULL, NULL), ('x:other', 30, 35, 'error');
           INSERT INTO events VALUES ('x:a', 15, 100, 5, 1000, 10), ('x:a', 35, 1, 0, 0, 1), ('x:a', 99, 7, 7, 7, 7), ('x:other', 30, 9, 9, 9, 9)`);
  const sessions = ["x:a", "x:b", "y:c", "y:idle"];
  assert.deepEqual(unfinishedCounts(db, sessions, 10, 50), { error: 2, "usage-limit": 1 });
  assert.deepEqual(tokensBetween(db, sessions, 10, 50), [
    { agent: "x", sessions: 2, unmeasured: 1, input: 106, cached: 1000, output: 11 },
    { agent: "y", sessions: 1, unmeasured: 1, input: 0, cached: 0, output: 0 },
  ]);
  assert.deepEqual(tokensBetween(db, ["y:idle"], 10, 50), []);
});
