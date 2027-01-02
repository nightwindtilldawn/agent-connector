// What a holder's wait on a CI check is told by development coordination (src/team-waits.ts, docs/team-recovery.md):
// only a result of the exact commit of the one branch the wait says it is on, only one that is new to the wait by the
// service's own word, only where the owner lets findings wake sessions and lets the source be read, and only ever to
// make the wait due earlier. On development coordination's own parts with a real repository in a temporary folder and
// a GitHub in memory. Nothing here reaches the network.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import type { DevelopmentSettings } from "../src/development/types.ts";
import { MIGRATIONS } from "../src/migrations.ts";
import {
  beginWait,
  type ChecksSource,
  dueBy,
  endWait,
  followed,
  lookedAt,
  openWait,
  seenChecks,
  type Wait,
  type WaitKind,
  waitsInFolder,
} from "../src/team-waits.ts";
import { FakeGithub, fails, type Job, passes } from "./development-github.ts";
import { development } from "./development-world.ts";

const WORKER = "claude:worker";
const OTHER = "claude:other";
const TASK = "task-one";
const MINUTE = 60_000;

const HOLDS = `INSERT INTO work_claims (id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
  VALUES (?, ?, ?, ?, 'claude', '{}', 'corroborated', 'allow-corroborated', 'active', 'in_progress', 1, 1)`;

async function world(t: TestContext, settings: Partial<DevelopmentSettings> = {}) {
  let clock = () => Date.now();
  const github = new FakeGithub(() => clock());
  const w = development(t, { settings: { github: true, wake: true, ...settings }, sources: [github.source()] });
  clock = w.clock;
  const project = w.repo.path;
  /** A session holds a task: the claim a wait and a branch's registration are about. */
  const holds = (session: string, task: string) => {
    w.db.prepare(HOLDS).run(`claim-${task}`, task, project, session);
    return `claim-${task}`;
  };
  const claim = holds(WORKER, TASK);
  const at = w.repo.branch("feature", { "one.txt": "1\n" });
  const registers = (session = WORKER, branch = "feature", task = TASK) => w.branches.register(w.caller(session), { branch, task });
  await registers();
  // What the engine gives Team of development coordination (src/compose.ts): five reads.
  const source: ChecksSource = {
    wakes: (p) => w.projects.wakes(p),
    retargeted: (p) => w.branches.retargeted(p),
    branches: (p) => w.branches.rows(p),
    found: (p, commit, branch) => w.ci.found(p, commit, branch),
    untold: (p, commit, branch, session, since) => w.ci.untold(p, commit, branch, session, since),
  };
  /** GitHub runs the commit a branch is at, and says the run was for that branch, or for the one named. */
  const runs = (ref: string, jobs: Job[], branch = ref) => github.run(w.repo.head(ref), jobs, branch);
  /** The holder reports that it waits, as report_progress records it: with what the wait is on, where that can be followed. */
  const waits = (minutes = 60, kind: WaitKind = "ci", task = TASK, session = WORKER) => {
    const on = kind === "ci" ? followed(source, { session, project, task }) : null;
    return beginWait(w.db, { claim: `claim-${task}`, task, kind, note: "", minutes, on }, w.clock());
  };
  const pass = async () => {
    w.later(MINUTE);
    await w.look();
  };
  let n = 1;
  /** The worker's next commit on its branch, with a run of it. It registers the branch again, as it is told to. */
  const push = async (jobs: Job[], registered = true) => {
    const commit = w.repo.commit({ "one.txt": `${++n}\n` }, `Attempt ${n}`, at);
    const run = github.run(commit, jobs, "feature");
    if (registered) await registers();
    return { commit, run };
  };
  /** The run's jobs end now, by GitHub's own clock, as these. */
  const ends = (run: ReturnType<FakeGithub["run"]>, jobs: Job[]) => {
    const to = Math.round((w.clock() - run.at) / 1000) - (run.attempts.length - 1) * 600;
    github.now(
      run,
      jobs.map((j) => ({ ...j, to })),
    );
  };
  const seen = (wait: Wait) => seenChecks(w.db, source, wait);
  const due = (wait: Wait) => dueBy(wait, w.clock(), seen(wait));
  /** Why the wait is shown no result, as its holder is told at its check-in. */
  const unknown = (wait: Wait) => lookedAt(w.db, source, wait).unknown;
  const all = { ...w, github, project, claim, holds, registers, source, waits, pass, push, ends, seen, due, runs, unknown };
  return { ...all, head: () => w.repo.head("feature"), main: () => w.repo.head("main") };
}

test("a wait on a CI check says which branch and commit it is on, and is due once that commit's checks passed, not while one of them runs", async (t) => {
  const w = await world(t);
  const run = w.runs("feature", [{ name: "tests" }, { name: "lint" }]);
  const wait = w.waits(60);
  assert.deepEqual(wait.on, { branch: "feature", head: w.head() });
  assert.deepEqual(openWait(w.db, w.claim)?.on, wait.on, "it is in the ledger");
  await w.pass();
  w.ends(run, [{ name: "tests" }, passes("lint")]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, null], "one still runs: nothing is known yet");
  w.ends(run, [passes("tests"), passes("lint")]);
  await w.pass();
  const seen = w.seen(wait)!;
  assert.deepEqual(
    [seen.branch, seen.commit, seen.state, seen.passed, seen.failed, seen.excused],
    ["feature", w.head(), "passed", 2, 0, 0],
    "its own branch, the exact commit, and what the checks came to",
  );
  assert.ok(seen.at > wait.began && w.clock() < wait.until);
  assert.equal(w.due(wait), "result", "long before the time its holder gave");
});

test("the time a holder gave is the latest its wait is due, whatever is or isn't seen", async (t) => {
  const w = await world(t);
  w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(10);
  await w.pass();
  assert.equal(w.due(wait), null);
  w.later(10 * MINUTE);
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, "time"], "the check still runs for all the monitor knows, and the holder is asked all the same");
});

test("a result that ended before the wait began isn't what the wait is on, however late it is first read", async (t) => {
  const w = await world(t);
  // The checks passed, and nobody read them. Minutes later the holder reports that it waits. Then they are read.
  w.runs("feature", [passes()]);
  w.later(5 * MINUTE);
  const wait = w.waits(30);
  assert.deepEqual(wait.on, { branch: "feature", head: w.head() });
  await w.pass();
  const found = w.ci.found(w.project, w.head(), "feature").checks!;
  assert.ok(found.at > wait.began && found.endedAt! < wait.began, "found after the wait began, and ended before it");
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, null], "when it was looked at says nothing of when it happened");
  assert.equal(w.unknown(wait), "not-new", "and its holder is told that what is on record isn't new to its wait");
  // The same for one that is read first and waited on afterwards.
  const late = w.waits(30);
  assert.deepEqual([w.seen(late), w.due(late)], [null, null]);
  w.later(30 * MINUTE);
  assert.equal(w.due(late), "time");
});

test("an earlier attempt's result doesn't end a wait, and the attempt that ends after it began does", async (t) => {
  const w = await world(t);
  const run = w.runs("feature", [passes()]);
  await w.pass();
  w.later(5 * MINUTE);
  const wait = w.waits(60);
  // Somebody runs the checks again. The first attempt's pass is all that is on record until the next reading.
  w.github.again(run, [{ name: "tests" }]);
  assert.equal(w.seen(wait), null, "the earlier attempt passed before the wait");
  await w.pass();
  assert.equal(w.seen(wait), null, "the new attempt runs");
  w.ends(run, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait)?.state, w.due(wait)], ["passed", "result"]);
});

test("two runs of one check for the branch's commit are two things: the one that passed doesn't end the wait while the other goes", async (t) => {
  const w = await world(t);
  const first = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  await w.pass();
  const second = w.runs("feature", [{ name: "tests" }]);
  await w.pass();
  w.ends(second, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait), w.unknown(wait)], [null, null, "running"], "the first run still goes");
  // Development coordination goes by each check's latest run, as it always did.
  assert.deepEqual([w.ci.summary(w.project, w.head())?.state, w.ci.summary(w.project, w.head())?.pending], ["passed", 0]);
  w.ends(first, [passes()]);
  await w.pass();
  const seen = w.seen(wait)!;
  assert.deepEqual([seen.state, seen.passed, seen.failed, w.due(wait)], ["passed", 2, 0, "result"], "both have ended, and each is counted");
});

test("of two runs of one check at once, the one that fails is shown though the one begun after it passed, and the wait is its time", async (t) => {
  const w = await world(t);
  const first = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  await w.pass();
  const second = w.runs("feature", [{ name: "tests" }]);
  await w.pass();
  w.ends(second, [passes()]);
  await w.pass();
  w.ends(first, [fails("tests", "adds two numbers")]);
  await w.pass();
  const seen = w.seen(wait)!;
  assert.deepEqual([seen.state, seen.passed, seen.failed, seen.excused], ["failed", 1, 1, 0]);
  assert.equal(w.due(wait), null, "it isn't told as a pass");
  w.later(60 * MINUTE);
  assert.equal(w.due(wait), "time");
});

test("a run's earlier attempt is superseded by its later one, and by no other run", async (t) => {
  const w = await world(t);
  w.runs("main", [passes()]);
  const first = w.runs("feature", [{ name: "tests" }]);
  const second = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  await w.pass();
  w.ends(first, [fails("tests", "adds two numbers")]);
  await w.pass();
  w.github.again(first, [{ name: "tests" }]);
  w.ends(second, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.unknown(wait)], [null, "running"], "the first run goes again");
  w.later(10 * MINUTE);
  w.ends(first, [passes()]);
  await w.pass();
  const seen = w.seen(wait)!;
  assert.deepEqual(
    [seen.state, seen.passed, seen.failed, w.due(wait)],
    ["passed", 2, 0, "result"],
    "the attempt that failed isn't counted beside the one after it",
  );
});

test("a run that failed before another run of the same check passed is shown as failed and excused, and holds the wait up no longer", async (t) => {
  const w = await world(t);
  w.runs("main", [passes()]);
  const first = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  await w.pass();
  w.ends(first, [fails("tests", "adds two numbers")]);
  await w.pass();
  assert.deepEqual([w.seen(wait)?.state, w.due(wait)], ["failed", null]);
  const second = w.runs("feature", [{ name: "tests" }]);
  await w.pass();
  assert.equal(w.unknown(wait), "running");
  w.ends(second, [passes()]);
  await w.pass();
  const seen = w.seen(wait)!;
  assert.deepEqual(
    [seen.passed, seen.failed, seen.excused, w.due(wait)],
    [1, 1, 1, "result"],
    "development coordination excused the failure by the later pass",
  );
});

test("a wait is on the commit its branch was at when it began: once the branch moves it is told nothing, until its holder waits again", async (t) => {
  const w = await world(t);
  const first = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  await w.pass();
  // Another commit. The first commit's checks pass after that: they are of a commit the branch has left.
  const second = await w.push([{ name: "tests" }], false);
  await w.pass();
  w.ends(first, [passes()]);
  await w.pass();
  assert.notEqual(wait.on?.head, w.head());
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, null], "the commit it waited on isn't where its branch is");
  w.ends(second.run, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, null], "and the new commit's checks aren't what it said it waits on");
  // It waits again, on the commit its branch is at now: registered first, so that the engine knows of it.
  const third = await w.push([{ name: "tests" }]);
  const again = w.waits(60);
  assert.deepEqual(again.on, { branch: "feature", head: third.commit });
  await w.pass();
  w.ends(third.run, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(again)?.commit, w.due(again)], [third.commit, "result"]);
  // A commit made after the registration isn't known when the wait begins: the wait is on the commit before it, and so on nothing.
  const fourth = await w.push([{ name: "tests" }], false);
  const unseen = w.waits(60);
  assert.equal(unseen.on?.head, third.commit);
  await w.pass();
  w.ends(fourth.run, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(unseen), w.due(unseen)], [null, null]);
});

test("with two branches registered for the task, which one a wait is on can't be told: it follows neither, whichever passes", async (t) => {
  const w = await world(t);
  // Branch A passed before the wait, and is first read after it began. Branch B, of the same session and task, still runs.
  w.runs("feature", [passes()]);
  w.repo.branch("second", { "two.txt": "2\n" });
  await w.registers(WORKER, "second");
  const b = w.runs("second", [{ name: "tests" }]);
  w.later(5 * MINUTE);
  const wait = w.waits(60);
  assert.equal(wait.on, null, "nothing is followed");
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, null], "the stale pass of one branch starts no turn");
  w.ends(b, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, null], "and neither does the other's fresh one");
  w.later(60 * MINUTE);
  assert.equal(w.due(wait), "time");
});

test("a second branch registered for the task after the wait began makes it ambiguous, and it is told nothing more", async (t) => {
  const w = await world(t);
  const run = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  assert.equal(wait.on?.branch, "feature");
  w.repo.branch("second", { "two.txt": "2\n" });
  await w.registers(WORKER, "second");
  await w.pass();
  w.ends(run, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, null]);
});

test("a run of the same commit that was for another branch tells a wait nothing, where it is the only run there is", async (t) => {
  const w = await world(t);
  // Nothing was run for the waiting branch. Another branch is at the same commit, and its run passes after the wait began.
  const sibling = w.runs("feature", [{ name: "tests" }], "sibling");
  const wait = w.waits(60);
  assert.deepEqual(wait.on, { branch: "feature", head: w.head() });
  await w.pass();
  w.ends(sibling, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, null], "no result is reported for a branch nothing was run for");
  // Development coordination's own summary of the commit is every run of it, as it always was. That isn't asked here.
  assert.deepEqual([w.ci.summary(w.project, w.head())?.state, w.ci.found(w.project, w.head(), "feature").checks], ["passed", null]);
  w.later(60 * MINUTE);
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, "time"], "the time its holder gave is what is left");
  assert.equal(w.unknown(wait), "no-checks", "and at its check-in it is told that nothing was run for its branch");
});

test("beside the waiting branch's own run, another branch's run of the same commit neither ends the wait nor holds it up, and isn't counted", async (t) => {
  const w = await world(t);
  const own = w.runs("feature", [{ name: "tests" }]);
  const sibling = w.runs("feature", [{ name: "tests" }, { name: "lint" }], "sibling");
  const wait = w.waits(60);
  await w.pass();
  // The other branch's run passes first, and later. Its checks have the same names.
  w.ends(sibling, [passes("tests"), passes("lint")]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait), w.unknown(wait)], [null, null, "running"], "its own run still goes");
  // Then the other branch's runs again and hangs. This branch's own run passes: that is all the wait is on.
  w.github.again(sibling, [{ name: "tests" }, { name: "lint" }]);
  w.ends(own, [passes("tests")]);
  await w.pass();
  const seen = w.seen(wait)!;
  assert.deepEqual([seen.branch, seen.state, seen.passed, seen.failed, w.due(wait), w.unknown(wait)], ["feature", "passed", 1, 0, "result", null]);
  assert.equal(w.ci.summary(w.project, w.head())?.pending, 2, "the commit's own summary still counts every run");
});

test("a fork's branch of the same name at the same commit is no run of this repository's branch", async (t) => {
  const w = await world(t);
  const theirs = w.runs("feature", [{ name: "tests" }]);
  theirs.fork = "someone/project";
  const wait = w.waits(60);
  await w.pass();
  w.ends(theirs, [passes()]);
  await w.pass();
  // GitHub names the branch, and another repository: which branch of this one it was for isn't said.
  assert.deepEqual([w.seen(wait), w.due(wait), w.unknown(wait)], [null, null, "unattributed"]);
});

test("a run on record without the branch it was for leaves the wait at its time, whatever the branch's own run says", async (t) => {
  const w = await world(t);
  const own = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  await w.pass();
  w.ends(own, [passes()]);
  await w.pass();
  assert.equal(w.due(wait), "result");
  // As a ledger from before the branch was kept has it: a run of the commit, and nothing of what it was for.
  w.db.prepare("UPDATE development_runs SET branch = NULL WHERE commit_id = ?").run(w.head());
  assert.deepEqual([w.seen(wait), w.due(wait), w.unknown(wait)], [null, null, "unattributed"], "it may be this branch's or another's");
  w.later(60 * MINUTE);
  assert.deepEqual([w.due(wait), w.unknown(wait)], ["time", "unattributed"]);
});

test("the owner's own checks of a commit name no branch: they end no wait and hold none up", async (t) => {
  const w = await world(t);
  const own = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  await w.pass();
  // An integration ran the owner's checks on this very commit, and they passed. Not what the holder started.
  w.later(MINUTE);
  w.ci.local(w.project, "integration-1", [{ commit: w.head(), check: "npm test", passed: true, tail: "" }]);
  assert.deepEqual([w.seen(wait), w.due(wait), w.unknown(wait)], [null, null, "running"]);
  // And one of them failing takes nothing from what the service's own run says of the branch.
  w.ci.local(w.project, "integration-2", [{ commit: w.head(), check: "npm run lint", passed: false, tail: "It failed." }]);
  w.ends(own, [passes()]);
  await w.pass();
  const seen = w.seen(wait)!;
  assert.deepEqual([seen.state, seen.passed, seen.failed, w.due(wait)], ["passed", 1, 0, "result"]);
});

test("a failed check that is the branch's to correct doesn't end the wait early: its session is told of it by development coordination, once", async (t) => {
  const w = await world(t);
  w.runs("main", [passes()]);
  const run = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  await w.pass();
  w.ends(run, [fails("tests", "adds two numbers")]);
  await w.pass();
  const seen = w.seen(wait)!;
  assert.deepEqual([seen.state, seen.failed, seen.excused], ["failed", 1, 0], "what failed is shown as it is");
  assert.equal(w.due(wait), null, "no second way of waking for one failure");
  assert.deepEqual(
    w.told(WORKER).map((n) => n.kind),
    ["ci-failed"],
  );
  w.later(60 * MINUTE);
  assert.equal(w.due(wait), "time", "and the time it gave still comes");
});

test("a failed check its holder is told nothing more of ends the wait: the same commit run again, and one after the corrections are used up", async (t) => {
  const w = await world(t, { corrections: 1 });
  w.runs("main", [passes()]);
  const { run } = await w.push([fails("tests", "adds two numbers")]);
  await w.pass();
  assert.equal(w.told(WORKER).length, 1);
  // It takes that for chance, has the job run again itself, and waits for it. A word for each such try would never end.
  w.github.again(run, [{ name: "tests" }]);
  w.later(11 * MINUTE);
  const again = w.waits(240);
  await w.pass();
  assert.deepEqual([w.due(again), w.unknown(again)], [null, "running"]);
  w.ends(run, [fails("tests", "adds two numbers")]);
  await w.pass();
  assert.deepEqual([w.told(WORKER), w.seen(again)?.state, w.seen(again)?.untold, w.due(again)], [[], "failed", true, "result"]);
  endWait(w.db, w.claim, "reported", w.clock());

  // The next one is the last: that is told, and no other after it.
  for (const told of [1, 0]) {
    await w.push([{ name: "tests" }]);
    const wait = w.waits(240);
    w.later(MINUTE);
    w.ends(w.github.runs.at(-1)!, [fails("tests", "adds two numbers")]);
    await w.pass();
    assert.deepEqual([w.told(WORKER).length, w.due(wait)], [told, told ? null : "result"]);
    endWait(w.db, w.claim, "reported", w.clock());
  }
});

test("a workflow run that goes on holds the wait also while none of its jobs is open", async (t) => {
  const w = await world(t);
  // One waits for its turn and has no job yet. The other's second job needs the first, and isn't listed before that is over.
  for (const jobs of [[], [passes("build")]]) {
    const { run } = await w.push([passes("lint")]);
    const held = w.runs("feature", []);
    w.github.goes(held, "pending");
    const wait = w.waits(120);
    w.later(MINUTE);
    w.ends(run, [passes("lint")]);
    w.ends(held, jobs);
    await w.pass();
    assert.deepEqual([w.due(wait), w.unknown(wait)], [null, "running"]);
    w.github.goes(held, null);
    w.ends(held, [...jobs, passes("tests")]);
    await w.pass();
    assert.deepEqual([w.seen(wait)?.passed, w.seen(wait)?.failed, w.due(wait)], [2 + jobs.length, 0, "result"]);
    endWait(w.db, w.claim, "reported", w.clock());
  }
});

test("a failure that isn't the branch's to correct ends the wait: nobody else would tell its holder", async (t) => {
  const w = await world(t);
  // It fails on the target as well: not what this branch did.
  w.runs("main", [passes("new"), fails("old", "always broken")]);
  const run = w.runs("feature", [{ name: "new" }, { name: "old" }]);
  const wait = w.waits(60);
  await w.pass();
  w.ends(run, [passes("new"), fails("old", "always broken")]);
  await w.pass();
  const seen = w.seen(wait)!;
  assert.deepEqual([seen.state, seen.failed, seen.excused, w.told(WORKER)], ["failed", 1, 1, []], "it failed all the same, and is shown as failed");
  assert.equal(w.due(wait), "result");
});

test("checks that were all cancelled say nothing of the commit, and end the wait as no result", async (t) => {
  const w = await world(t);
  const run = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  await w.pass();
  w.ends(run, [{ name: "tests", conclusion: "cancelled" }]);
  await w.pass();
  const seen = w.seen(wait)!;
  assert.deepEqual([seen.state, seen.passed, seen.failed], ["no-result", 0, 0], "neither passed nor failed");
  assert.equal(w.due(wait), "result");
});

test("only the holder's own branch, registered by it for this very task, tells a wait anything", async (t) => {
  const w = await world(t);
  // Another session's branch, a branch the holder registered for another task, and one nobody registered.
  w.repo.branch("theirs", { "two.txt": "2\n" });
  w.repo.branch("elsewhere", { "three.txt": "3\n" });
  w.repo.branch("nobodys", { "four.txt": "4\n" });
  w.holds(OTHER, "task-two");
  w.holds(WORKER, "task-three");
  await w.registers(OTHER, "theirs", "task-two");
  await w.registers(WORKER, "elsewhere", "task-three");
  const wait = w.waits(60);
  const theirs = w.waits(60, "ci", "task-two", OTHER);
  const third = w.waits(60, "ci", "task-three");
  assert.deepEqual([wait.on?.branch, theirs.on?.branch, third.on?.branch], ["feature", "theirs", "elsewhere"], "each is on its own");
  const runs = Object.fromEntries(["theirs", "elsewhere", "nobodys", "feature"].map((ref) => [ref, w.runs(ref, [{ name: "tests" }])]));
  await w.pass();
  for (const ref of ["theirs", "nobodys"]) w.ends(runs[ref]!, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.seen(theirs)?.branch, w.seen(third)], [null, "theirs", null], "the other session's result is its own wait's");
  w.ends(runs.elsewhere!, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.seen(third)?.branch], [null, "elsewhere"], "and the other task's is the other task's");
  w.ends(runs.feature!, [passes()]);
  await w.pass();
  assert.equal(w.seen(wait)?.branch, "feature");
  // The task changes hands: what its branch's checks said is the first holder's, and tells the next one nothing.
  w.db.prepare("UPDATE work_claims SET state = 'released', ended_at = ? WHERE id = ?").run(w.clock(), w.claim);
  w.db.prepare(HOLDS).run("claim-again", TASK, w.project, OTHER);
  const taken = beginWait(w.db, { claim: "claim-again", task: TASK, kind: "ci", note: "", minutes: 60, on: wait.on }, w.clock());
  const next = w.runs("feature", [{ name: "tests" }]);
  await w.pass();
  w.ends(next, [passes()]);
  await w.pass();
  assert.deepEqual(
    [followed(w.source, { session: OTHER, project: w.project, task: TASK }), w.seen(taken)],
    [null, null],
    "also if its wait named that very branch and commit",
  );
});

test("a branch with no commit of its own has no checks of its own: a wait on it follows nothing", async (t) => {
  const w = await world(t);
  w.repo.branch("begun");
  w.holds(OTHER, "task-two");
  await w.registers(OTHER, "begun", "task-two");
  assert.equal(w.repo.head("begun"), w.main());
  const wait = w.waits(60, "ci", "task-two", OTHER);
  assert.equal(wait.on, null);
  const run = w.runs("main", [{ name: "tests" }]);
  await w.pass();
  w.ends(run, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait)], [null, null], "the target's checks say nothing of its work");
});

test("nothing is seen where the owner doesn't let findings wake sessions, or doesn't let the source be read, and the wait is its time again", async (t) => {
  const w = await world(t);
  const run = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  await w.pass();
  w.ends(run, [passes()]);
  await w.pass();
  assert.equal(w.due(wait), "result");
  const save = (settings: Partial<DevelopmentSettings>) => w.projects.save(w.project, { github: true, ...settings }, w.projects.of(w.project).revision);
  // Asked again at every read: a switch the owner turns off counts for the wait that was already due.
  save({ mode: "coordinate", wake: false });
  assert.deepEqual([w.seen(wait), w.due(wait), w.unknown(wait)], [null, null, "waking-off"], "waking sessions is off");
  assert.equal(followed(w.source, { session: WORKER, project: w.project, task: TASK }), null, "and a wait that begins now says nothing of a branch");
  save({ mode: "observe", wake: true });
  assert.deepEqual([w.due(wait), w.unknown(wait)], [null, "waking-off"], "only watching");
  save({ mode: "off", wake: true });
  assert.deepEqual([w.due(wait), w.unknown(wait)], [null, "waking-off"], "off");
  save({ mode: "coordinate", wake: true });
  assert.deepEqual([w.due(wait), w.unknown(wait)], ["result", null], "allowed again");
  // The source's own switch, apart from waking: what GitHub said before it was turned off is on record, and nobody
  // looks whether it is still so.
  save({ mode: "coordinate", wake: true, github: false });
  const off = w.ci.found(w.project, w.head(), "feature");
  assert.deepEqual([w.projects.wakes(w.project), off.read, off.checks?.state], [true, false, "passed"], "GitHub isn't followed, and what it said is on record");
  assert.deepEqual([w.seen(wait), w.due(wait), w.unknown(wait)], [null, null, "source-off"]);
  save({ mode: "coordinate", wake: true });
  assert.equal(w.due(wait), "result");
  // Another target chosen, and nobody has looked since: what the branches were compared with isn't what counts now.
  w.repo.git(["branch", "-q", "release", "main"]);
  save({ mode: "coordinate", wake: true, target: "release" });
  assert.deepEqual([w.due(wait), followed(w.source, { session: WORKER, project: w.project, task: TASK })], [null, null], "until the next look");
  assert.equal(w.unknown(wait), "target-changed");
  await w.pass();
  assert.equal(w.due(wait), "result");
});

test("which service is read is asked when a wait is looked at, not when it begins: one that began with GitHub off is told a new result once it is on", async (t) => {
  const w = await world(t, { github: false });
  const run = w.runs("feature", [{ name: "tests" }]);
  // Waking is on, so the wait says what it is on. Nothing reads GitHub, and nothing is on record.
  const wait = w.waits(60);
  assert.deepEqual(wait.on, { branch: "feature", head: w.head() });
  const asked = w.github.calls.length;
  await w.pass();
  w.ends(run, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait), w.unknown(wait), w.github.calls.length], [null, null, "source-off", asked], "nobody asked GitHub");
  // The owner turns it on. The result ended after the wait began and is read after it began: it is what the wait is on.
  w.projects.save(w.project, { mode: "coordinate", wake: true, github: true }, w.projects.of(w.project).revision);
  assert.deepEqual([w.due(wait), w.unknown(wait)], [null, "no-checks"], "allowed, and nothing is read yet");
  await w.pass();
  assert.deepEqual([w.seen(wait)?.state, w.due(wait), w.unknown(wait)], ["passed", "result", null]);
});

test("whether findings may wake sessions is asked when a wait begins too: one that began with waking off says nothing of a branch, and stays so", async (t) => {
  const w = await world(t, { wake: false });
  const run = w.runs("feature", [{ name: "tests" }]);
  const wait = w.waits(60);
  assert.deepEqual([wait.on, w.unknown(wait)], [null, "not-followed"]);
  w.projects.save(w.project, { mode: "coordinate", wake: true, github: true }, w.projects.of(w.project).revision);
  await w.pass();
  w.ends(run, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(wait), w.due(wait), w.unknown(wait)], [null, null, "not-followed"], "what a wait is on is said once, when it begins");
  w.later(60 * MINUTE);
  assert.equal(w.due(wait), "time");
  // Its holder says that it waits again, now that waking is on: that wait is followed.
  assert.deepEqual(w.waits(60).on, { branch: "feature", head: w.head() });
});

test("a holder is told in one word why its wait is shown no result, and only checks that still run are called running", async (t) => {
  const w = await world(t);
  // A wait on tests has no checks to be told of, and neither has one whose claim ended.
  assert.equal(w.unknown(w.waits(30, "tests")), null);
  const wait = w.waits(60);
  assert.equal(w.unknown(wait), "no-checks", "nothing was run yet");
  const run = w.runs("feature", [{ name: "tests" }]);
  await w.pass();
  assert.equal(w.unknown(wait), "running");
  // The branch moves: the commit the wait is on isn't where its branch is.
  await w.push([{ name: "tests" }], false);
  await w.pass();
  assert.equal(w.unknown(wait), "branch-changed");
  w.ends(run, [passes()]);
  await w.pass();
  assert.deepEqual([w.due(wait), w.unknown(wait)], [null, "branch-changed"]);
  w.db.prepare("UPDATE work_claims SET state = 'released', ended_at = ? WHERE id = ?").run(w.clock(), w.claim);
  assert.equal(w.unknown(wait), null);
});

test("a wait on tests or a build is never ended by a check, and one whose claim ended is told nothing", async (t) => {
  const w = await world(t);
  const run = w.runs("feature", [{ name: "tests" }]);
  const local = w.waits(60, "tests");
  assert.equal(local.on, null);
  await w.pass();
  w.ends(run, [passes()]);
  await w.pass();
  assert.deepEqual([w.seen(local), w.due(local)], [null, null]);
  const next = await w.push([{ name: "tests" }]);
  const wait = w.waits(60, "ci");
  await w.pass();
  w.ends(next.run, [passes()]);
  await w.pass();
  assert.equal(w.due(wait), "result");
  // The claim ends, by whatever: the wait ends with it, and what is left of it is told nothing.
  w.db.prepare("UPDATE work_claims SET state = 'released', ended_at = ? WHERE id = ?").run(w.clock(), w.claim);
  assert.equal(w.seen(wait), null);
  const kept = w.db.prepare("SELECT how FROM team_waits WHERE id = ?").get(wait.id) as { how: string };
  assert.equal(kept.how, "claim-ended");
});

test("what a wait is on is said once: it can't be changed, a wait on anything else can't have it, and waits from before say nothing", (t) => {
  // A ledger from before the version that adds what a wait is on, with a wait in it.
  const CHECKS = MIGRATIONS.find((m) => m.description.includes("wait on a CI check"))!;
  const db = openDb(
    ":memory:",
    MIGRATIONS.filter((m) => m.version < CHECKS.version),
  );
  t.after(() => db.close());
  db.prepare(HOLDS).run("c1", "t1", "p", WORKER);
  const old = beginWait(db, { claim: "c1", task: "t1", kind: "ci", note: "", minutes: 30 }, 1000);
  assert.equal(old.on, null);
  CHECKS.up(db);
  assert.deepEqual(openWait(db, "c1"), { ...old, on: null }, "it is kept as it was, and follows nothing");
  const on = { branch: "feature", head: "0123456789012345678901234567890123456789" };
  const wait = beginWait(db, { claim: "c1", task: "t1", kind: "ci", note: "", minutes: 30, on }, 2000);
  assert.deepEqual([wait.on, openWait(db, "c1")?.on], [on, on]);
  for (const change of ["branch = 'other'", "head = 'other'", "branch = NULL, head = NULL"])
    assert.throws(() => db.exec(`UPDATE team_waits SET ${change} WHERE id = ${wait.id}`), /A wait only ends, once/, change);
  assert.equal(beginWait(db, { claim: "c1", task: "t1", kind: "tests", note: "", minutes: 30, on }, 3000).on, null, "only a wait on a CI check is on a branch");
  const put = "INSERT INTO team_waits(claim, task, kind, began, until, branch, head) VALUES ('c1', 't1', ?, 5000, 6000, ?, ?)";
  endWait(db, "c1", "reported", 4000);
  assert.throws(() => db.prepare(put).run("tests", on.branch, on.head), /CHECK/);
  assert.throws(() => db.prepare(put).run("ci", on.branch, null), /CHECK/);
});

test("a session waits in its own folder only on what it started there: tests, a build or something else, until that is due", async (t) => {
  const w = await world(t);
  const inFolder = (session = WORKER) => waitsInFolder(w.db, session, w.clock());
  assert.equal(inFolder(), false, "it waits on nothing");
  w.waits(30, "ci");
  assert.equal(inFolder(), false, "a CI check runs elsewhere");
  for (const kind of ["tests", "build", "other"] as const) {
    w.waits(30, kind);
    assert.deepEqual([inFolder(), inFolder(OTHER)], [true, false], kind);
  }
  w.later(30 * MINUTE);
  assert.equal(inFolder(), false, "due: it is asked for its task, and nothing is held back any more");
  w.waits(30, "build");
  assert.equal(inFolder(), true);
  endWait(w.db, w.claim, "reported", w.clock());
  assert.equal(inFolder(), false, "its next report ended the wait");
  w.waits(30, "tests");
  w.db.prepare("UPDATE work_claims SET state = 'released', ended_at = ? WHERE id = ?").run(w.clock(), w.claim);
  assert.equal(inFolder(), false, "and so did the end of its claim");
});
