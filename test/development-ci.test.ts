// CI monitoring (src/development/ci.ts, ci-rules.ts, ci-github.ts) against a GitHub in memory: whose failure it is, one
// word to its worker for each commit, corrections that count only when a fresh run says so, and bounds on all of it.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AGAIN_MS } from "../src/development/ci.ts";
import { classify, type Known, type Outcome, readLog } from "../src/development/ci-rules.ts";
import { repositoryOf } from "../src/development/ci-github.ts";
import { KEPT_MS, tidyDevelopment } from "../src/development/schema.ts";
import { developmentTool } from "../src/development/tool.ts";
import type { DevelopmentSettings } from "../src/development/types.ts";
import { FakeGithub, fails, gathers, type Job, jobId, passes } from "./development-github.ts";
import type { EngineSender } from "../src/messaging/messenger.ts";
import { development, journaled } from "./development-world.ts";

const WORKER = "claude:worker";
const LEAD = "claude:lead";
const TESTS = "CI / tests";

async function world(t: TestContext, settings: Partial<DevelopmentSettings> = {}, send?: EngineSender) {
  let clock = () => Date.now();
  const github = new FakeGithub(() => clock());
  const w = development(t, { settings: { github: true, ...settings }, sources: [github.source()], send });
  clock = w.clock;
  const at = w.repo.branch("feature", { "one.txt": "1\n" });
  await w.branches.register(w.caller(WORKER), { branch: "feature" });
  let n = 1;
  /** The worker's next commit, with a run of it. */
  const push = (jobs: Job[] | null = null) => {
    w.later(60_000);
    const commit = w.repo.commit({ "one.txt": `${++n}\n` }, `Attempt ${n}`, at);
    return { commit, run: jobs && github.run(commit, jobs) };
  };
  const pass = async () => {
    w.later(60_000);
    await w.look();
  };
  const told = (who = WORKER) => w.told(who).map((x) => [x.kind, x.facts.class, String(x.facts.commit).slice(0, 7)].join(" "));
  const failure = () => w.ci.view(w.repo.path)[0]!;
  return { ...w, github, at, push, pass, told, failure, head: () => w.repo.head("feature"), main: () => w.repo.head("main") };
}

// Seen in a run of real sessions: the builder proposed the state of the hosted checks, and its reviewer could give no
// verdict, since the tool showed it no branch and no check at all. And nobody could name the second of two failed ones.
test("while a session reviews a task it reads that task's branch and its checks by name, and nothing else of it", async (t) => {
  const w = await world(t);
  w.holds("task-1", WORKER);
  await w.branches.register(w.caller(WORKER), { branch: "feature", task: "task-1" });
  w.repo.branch("elsewhere", { "one.txt": "another\n" });
  await w.branches.register(w.caller("claude:other"), { branch: "elsewhere" });
  w.github.run(w.main(), [passes()]);
  w.github.run(w.head(), [passes("lint"), fails("tests", "adds two numbers")], "feature");
  // Of the same commit too, and not for this branch: a run for another one, and the owner's own check here. Found by the
  // fourth independent review, where the reviewer was shown both as this branch's, and whose branch it is.
  w.repo.git(["branch", "twin", "feature"]);
  w.github.run(w.head(), [passes("docs"), fails("windows", "only the twin's")], "twin");
  w.ci.local(w.repo.path, "an integration", [
    { check: "the owner's own", commit: w.head(), passed: false, tail: "Error: C:/Users/owner/private.txt is missing" },
  ]);
  await w.pass();
  // The tasks it could review, which list_tasks names no holder of either.
  const could = new Set<string>();
  const tool = developmentTool(
    w.development,
    () => {},
    () => could,
  );
  const REVIEWER = "codex:reviewer";
  const status = async (who = REVIEWER) => {
    const { principal, integration } = w.caller(who);
    return (await tool.run({ principal, integration, idempotencyKey: "r", args: { action: "status" } } as never)) as any;
  };
  assert.deepEqual((await status()).branches, [], "nothing of it before it reviews the task");
  w.reviews("task-1", REVIEWER);
  const seen = await status();
  const said = JSON.stringify(seen);
  for (const not of [WORKER, "twin", "private.txt", "owner's own", "CI / docs", "CI / windows"]) assert.ok(!said.includes(not), `${not} in ${said}`);
  const checks = {
    commit: w.head(),
    passed: { count: 1, names: ["CI / lint"] },
    running: { count: 0, names: [] },
    failed: { count: 1, names: ["CI / tests"] },
    excused: 0,
  };
  assert.deepEqual(
    seen.branches.map((b: any) => [b.branch, b.task, b.reviewing, b.ci, b.checks]),
    [["feature", "task-1", true, "failed", checks]],
  );
  assert.deepEqual([seen.failures.map((f: any) => [f.branch, f.check]), seen.meets, seen.news, seen.leads], [[["feature", "CI / tests"]], [], [], false]);
  const its = await status(WORKER);
  const [own] = its.branches;
  assert.deepEqual([own.reviewing, own.session, own.checks], [undefined, WORKER, checks]);
  // Whose work it is hears of everything that failed at its commit, as before.
  assert.ok(
    its.failures.some((f: any) => f.evidence.join().includes("private.txt")),
    JSON.stringify(its.failures),
  );
  // A service that doesn't say for which branch its checks ran leaves that open, and they aren't counted as this one's.
  w.db.prepare("UPDATE development_runs SET branch = NULL WHERE name = 'CI / docs'").run();
  const open = (await status()).branches[0].checks;
  assert.match(open.unattributed, /doesn't say for which branch/);
  assert.deepEqual({ ...open, unattributed: undefined }, { ...checks, unattributed: undefined });
  // It decides nothing about it: the branch is as little its own as before, and nobody is told of it in its place.
  const { principal, integration } = w.caller(REVIEWER);
  const complete = { action: "complete", branch: "feature", commit: w.head() };
  assert.equal(((await tool.run({ principal, integration, idempotencyKey: "c", args: complete } as never)) as any).ok, false);
  // One that leads as well reads all of it, and still not whose work it reviews, or could review. Found by the fifth one.
  const meets = w.repo.branch("rival", { "one.txt": "a rival's\n" });
  w.session("claude:third", meets);
  await w.pass();
  w.leads(REVIEWER);
  const leading = async () => {
    const all = await status();
    const text = JSON.stringify(all);
    return [
      all.leads,
      all.branches.length > 1,
      all.meets.length > 0,
      text.includes(WORKER),
      text.includes("claude:other"),
      text.includes("not told: you review"),
    ];
  };
  assert.deepEqual(await leading(), [true, true, true, false, true, true]);
  w.reviews("task-1", REVIEWER, false);
  assert.deepEqual(await leading(), [true, true, true, true, true, false], "its review is over, and it leads");
  could.add("task-1");
  assert.deepEqual(await leading(), [true, true, true, false, true, true]);
  w.db.prepare("UPDATE work_designations SET state = 'ended', reason = 'removed', ended_at = ? WHERE session = ?").run(w.clock(), REVIEWER);
  assert.deepEqual([(await status()).branches, (await status()).failures], [[], []], "nor once its review is over");
});

test("a regression is told to its worker once, with what failed, and is verified by a run of the next commit", async (t) => {
  const w = await world(t);
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  const first = w.head();
  w.github.run(first, [fails("tests", "adds two numbers")]);
  await w.pass();
  const [notice, ...more] = w.notices.take(w.repo.path, WORKER);
  assert.deepEqual(
    [notice!.kind, notice!.facts.class, notice!.facts.evidence, notice!.facts.commit, more],
    ["ci-failed", "regression", ["adds two numbers"], first, []],
  );
  await w.pass();
  assert.deepEqual([w.told(), w.told(LEAD)], [[], []], "one word, and none to the leader");
  const { commit } = w.push();
  await w.pass();
  assert.equal(w.failure().state, "correcting", "a new commit corrects nothing by itself");
  const run = w.github.run(commit, [{ name: "tests" }]);
  await w.pass();
  assert.deepEqual([w.failure().state, w.ci.summary(w.repo.path, commit)!.state], ["correcting", "pending"]);
  w.github.now(run, [passes()]);
  await w.pass();
  assert.deepEqual([w.failure().state, w.failure().corrections, w.told()], ["verified", 0, [`ci-verified regression ${commit.slice(0, 7)}`]]);
});

test("the checks of the target's commit don't make a branch finished that has nothing of its own yet", async (t) => {
  const w = await world(t);
  w.github.run(w.main(), [passes()]);
  const other = w.repo.branch("other");
  w.repo.write({ "one.txt": "other\n", "two.txt": "other\n" }, other);
  w.session("codex:other", other);
  await w.pass();
  await w.pass();
  const [found] = w.branches.overlaps(w.repo.path);
  const ref = (id: string | null) => w.branches.rows(w.repo.path).find((b) => b.id === id)?.ref;
  assert.deepEqual([found!.kind, found!.uncommitted, ref(found!.first), found!.why], ["conflict", true, "feature", "it changes fewer files"]);
});

test("failed corrections are bounded: the last is escalated, and its worker is told no more", async (t) => {
  const w = await world(t, { corrections: 2 });
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  w.github.run(w.head(), [fails("tests", "a")]);
  await w.pass();
  const said = [...w.told()];
  for (let i = 0; i < 5; i++) {
    w.push([fails("tests", "a")]);
    await w.pass();
    said.push(...w.told());
  }
  assert.deepEqual(
    said.map((s) => s.split(" ")[0]),
    ["ci-failed", "ci-failed", "ci-escalated"],
  );
  assert.deepEqual([w.told(LEAD).length, w.failure().state, w.failure().corrections >= 2], [1, "escalated", true]);
  w.push([passes()]);
  await w.pass();
  assert.equal(w.failure().state, "verified", "a pass still ends it");
});

test("two failures that take turns are bounded too", async (t) => {
  const w = await world(t, { corrections: 3 });
  w.github.run(w.main(), [passes("a"), passes("b")]);
  let told = 0;
  let escalated = 0;
  for (let i = 0; i < 20; i++) {
    w.push(i % 2 ? [passes("a"), fails("b", "b breaks")] : [fails("a", "a breaks"), passes("b")]);
    await w.pass();
    const said = w.told();
    told += said.filter((s) => s.startsWith("ci-failed")).length;
    escalated += said.filter((s) => s.startsWith("ci-escalated")).length;
  }
  assert.deepEqual([told, escalated], [6, 2], "the limit for each check, and one last word on it");
});

test("flaky, infrastructure and pre-existing failures aren't the worker's", async (t) => {
  const w = await world(t);
  w.leads(LEAD);
  w.github.run(w.main(), [passes("flaky"), passes("machine"), fails("old", "always broken")]);
  const flaky = w.github.run(w.head(), [fails("flaky", "sometimes"), passes("machine"), fails("old", "always broken")]);
  w.github.again(flaky, [passes("flaky"), passes("machine"), fails("old", "always broken")]);
  await w.pass();
  const by = () => Object.fromEntries(w.ci.view(w.repo.path).map((f) => [f.check, `${f.class} ${f.state}`]));
  assert.deepEqual([by()["CI / old"], w.told(), w.told(LEAD)], ["pre-existing excused", [], []]);
  w.push([passes("flaky"), { name: "machine", conclusion: "failure", step: "Set up job" }, passes("old")]);
  await w.pass();
  assert.equal(by()["CI / machine"], "infrastructure escalated");
  assert.equal(w.told(LEAD).length, 1);
});

/** A job that its machine ended before anything of the project ran. */
const machine = (name = "tests"): Job => ({ name, conclusion: "failure", step: "Set up job" });

test("a check that was escalated as the machine's and then really fails is told to its worker once, also after a restart", async (t) => {
  const w = await world(t);
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  const run = w.github.run(w.head(), [machine()]);
  await w.pass();
  const at = w.head().slice(0, 7);
  assert.deepEqual([w.failure().state, w.told(), w.told(LEAD)], ["escalated", [`ci-escalated infrastructure ${at}`], [`ci-escalated infrastructure ${at}`]]);
  // The very same commit, tried again on a machine that works: now it is the branch's.
  w.github.again(run, [fails("tests", "adds two numbers")]);
  w.later(60_000);
  await w.restart().look();
  assert.deepEqual([w.failure().class, w.failure().state, w.failure().corrections], ["regression", "open", 0]);
  const [notice, ...more] = w.notices.take(w.repo.path, WORKER);
  assert.deepEqual([notice?.kind, notice?.facts.evidence, notice?.facts.corrections, more], ["ci-failed", ["adds two numbers"], 0, []]);
  for (let i = 0; i < 3; i++) await w.restart().look();
  assert.deepEqual([w.told(), w.told(LEAD)], [[], []], "one word, however often it is read again");
});

test("a commit that a machine ended isn't counted against the worker, and the corrections allowed still end it", async (t) => {
  const w = await world(t, { corrections: 2 });
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  const kinds = (who = WORKER) => w.told(who).map((s) => s.split(" ").slice(0, 2).join(" "));
  const said: Array<[string, number, string[], string[]]> = [];
  // The machine's, the branch's, the machine's twice, and then the branch's until nobody is told any more.
  for (const job of [
    machine(),
    fails("tests", "a"),
    machine(),
    machine(),
    fails("tests", "a"),
    machine(),
    fails("tests", "a"),
    machine(),
    fails("tests", "a"),
  ]) {
    w.push([job]);
    await w.pass();
    said.push([w.failure().state, w.failure().corrections, kinds(), kinds(LEAD)]);
  }
  const [stops, fixes] = [["ci-escalated infrastructure"], ["ci-failed regression"]];
  assert.deepEqual(said, [
    ["escalated", 0, stops, stops],
    ["open", 0, fixes, []], // nobody had told its worker anything it could have corrected
    ["escalated", 0, stops, stops], // it did correct something, and the machine keeps that from being seen
    ["escalated", 0, [], []],
    ["open", 1, fixes, []],
    ["escalated", 1, stops, stops],
    ["escalated", 2, ["ci-escalated regression"], ["ci-escalated regression"]],
    ["escalated", 2, [], []],
    ["escalated", 3, [], []],
  ]);
});

test("a check that only machines ended and that passes then begins with no corrections used when it fails anew", async (t) => {
  const w = await world(t, { corrections: 1 });
  w.github.run(w.main(), [passes()]);
  w.github.run(w.head(), [machine()]);
  await w.pass();
  w.push([passes()]);
  await w.pass();
  w.told();
  const { commit } = w.push([fails("tests", "a")]);
  await w.pass();
  assert.deepEqual([w.failure().corrections, w.told()], [0, [`ci-failed regression ${commit.slice(0, 7)}`]]);
});

test("what became of a branch's checks goes to whoever holds its task now, and where nobody does to those who lead, once", async (t) => {
  const w = await world(t, { corrections: 5 });
  const [NEXT, LATER] = ["codex:next", "claude:later"];
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  w.holds("task-1", WORKER);
  await w.branches.register(w.caller(WORKER), { branch: "feature", task: "task-1" });
  const kinds = (who: string) => w.told(who).map((s) => s.split(" ")[0]);
  const all = () => [WORKER, NEXT, LATER, LEAD].map(kinds);
  w.push([fails("tests", "a")]);
  await w.pass();
  assert.deepEqual(all(), [["ci-failed"], [], [], []]);

  // The worker loses its task, and nobody has it yet. The very same result, read again and after a restart, is the leader's once.
  w.holds("task-1", null, "revoked");
  await w.pass();
  await w.restart().look();
  const [notice, ...more] = w.notices.take(w.repo.path, LEAD);
  assert.deepEqual([notice?.kind, notice?.facts.task, notice?.facts.heldBy, more], ["ci-failed", "task-1", null, []]);
  await w.pass();
  assert.deepEqual(all(), [[], [], [], []]);

  // Another session holds it. It hasn't taken the branch over yet, and is told all the same.
  w.holds("task-1", NEXT);
  await w.pass();
  await w.restart().look();
  assert.deepEqual(all(), [[], ["ci-failed"], [], []]);
  await w.branches.register(w.caller(NEXT), { branch: "feature", task: "task-1" });
  w.push([passes()]);
  await w.pass();
  assert.deepEqual(all(), [[], ["ci-verified"], [], []]);

  // One that waits unread when the task passes on is the next one's, and not the earlier one's any more.
  w.push([fails("tests", "b")]);
  await w.pass();
  assert.equal(w.notices.waiting(w.repo.path, NEXT), 1);
  w.holds("task-1", LATER, "lapsed");
  await w.pass();
  assert.deepEqual([w.notices.waiting(w.repo.path, NEXT), ...all()], [0, [], [], ["ci-failed"], []]);

  // A task that is done is nobody's. Its session is still the one that knows the branch, and whoever leads decides.
  await w.branches.register(w.caller(LATER), { branch: "feature", task: "task-1" });
  w.holds("task-1", null, "completed");
  w.push([fails("tests", "c")]);
  await w.pass();
  assert.deepEqual(all(), [[], [], ["ci-failed"], ["ci-failed"]]);
});

test("finished work whose checks say nothing for an hour is told to those who lead once, also after a restart, until a result comes", async (t) => {
  const w = await world(t);
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  let engine = { ...w };
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i += 10) {
      w.later(10 * 60_000);
      await engine.look();
    }
  };
  const finish = (commit: string) => w.branches.complete(w.caller(WORKER), "feature", commit);
  const waiting = (who = LEAD) => w.notices.waiting(w.repo.path, who);
  const { commit } = w.push();
  await minutes(180);
  assert.deepEqual([waiting(), w.ci.silent(w.repo.path)], [0, []], "nobody has said that it is finished");

  await finish(commit);
  const at = w.clock();
  await minutes(50);
  const run = w.github.run(commit, [{ name: "tests" }]);
  assert.equal(waiting(), 0);
  engine = { ...w, ...w.restart() };
  await minutes(20);
  const [notice, ...more] = w.notices.take(w.repo.path, LEAD);
  assert.deepEqual([notice?.kind, notice?.facts, more], ["ci-silent", { branch: "feature", commit, task: null, since: at, running: 1 }, []]);
  engine = { ...w, ...w.restart() };
  await minutes(180);
  // Nor after the time that settled notices are kept.
  tidyDevelopment(w.db, w.clock() + 2 * KEPT_MS);
  await minutes(10);
  assert.deepEqual([waiting(), waiting(WORKER)], [0, 0], "one word, and none to the worker");
  assert.deepEqual(
    engine.ci.silent(w.repo.path).map((s) => [s.ref, s.since, s.running, s.why]),
    [["feature", at, 1, null]],
  );
  w.github.now(run, [passes()]);
  await minutes(10);
  assert.deepEqual([waiting(), engine.ci.silent(w.repo.path)], [0, []]);

  // One nobody has read yet ends with the result, and when the branch moves on or is opened again.
  for (const ends of [
    (commit: string) => void w.github.run(commit, [passes()]),
    () => void w.push(),
    () => w.branches.complete(w.caller(WORKER), "feature", null).then(() => {}),
  ]) {
    const { commit } = w.push();
    await minutes(10);
    await finish(commit);
    await minutes(70);
    assert.equal(waiting(), 1);
    await ends(commit);
    await minutes(10);
    assert.deepEqual([waiting(), engine.ci.silent(w.repo.path)], [0, []]);
  }
});

test("checks that can't be read for an hour are told to those who lead once, with the finished work that waits for them", async (t) => {
  const w = await world(t);
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  w.holds("task-1", WORKER);
  await w.branches.register(w.caller(WORKER), { branch: "feature", task: "task-1" });
  w.repo.branch("other", { "two.txt": "1\n" });
  await w.branches.register(w.caller("codex:other"), { branch: "other" });
  w.repo.branch("done", { "three.txt": "1\n" });
  await w.branches.register(w.caller("codex:done"), { branch: "done" });
  w.github.run(w.repo.head("done"), [passes()]);
  let engine = { ...w };
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i += 10) {
      w.later(10 * 60_000);
      await engine.look();
    }
  };
  const noted = () =>
    w.db
      .prepare("SELECT outcome FROM audit_log WHERE action = 'development-ci-read' ORDER BY id")
      .all()
      .map((r) => r.outcome);
  const news = () => w.notices.take(w.repo.path, LEAD).map((n) => [n.kind, n.facts.branches, n.facts.why]);
  await minutes(10);
  await w.branches.complete(w.caller("codex:done"), "done", w.repo.head("done"));
  w.db
    .prepare(
      "INSERT INTO work_proposals (id, claim, task, revision, evidence, state, at) SELECT 'p', id, task, 1, '[]', 'pending', ? FROM work_claims WHERE task = 'task-1'",
    )
    .run(w.clock());

  // Once is nothing to speak of.
  w.github.down = "gh: no connection";
  await minutes(10);
  w.github.down = null;
  await minutes(10);
  assert.deepEqual(noted(), []);
  w.github.down = "gh: not signed in";
  await minutes(40);
  engine = { ...w, ...w.restart() };
  await minutes(20);
  assert.deepEqual(news(), []);
  await minutes(20);
  // Not "other", whose work isn't finished, and not "done", whose checks passed.
  assert.deepEqual(news(), [["ci-silent", ["feature"], "gh: not signed in"]]);
  assert.deepEqual(
    engine.ci.silent(w.repo.path).map((s) => [s.ref, s.why]),
    [["feature", "gh: not signed in"]],
  );
  engine = { ...w, ...w.restart() };
  await minutes(180);
  assert.deepEqual([news(), noted()], [[], ["failing"]], "once for as long as it lasts");

  w.github.run(w.head(), [passes()]);
  w.github.down = null;
  await minutes(40);
  assert.deepEqual([news(), engine.ci.silent(w.repo.path), noted()], [[], [], ["failing", "read"]]);
});

test("without anybody who leads, or any agent taking part, the owner is shown silent checks, and with GitHub off nobody waits for any", async (t) => {
  const w = await world(t);
  w.github.run(w.main(), [passes()]);
  const { commit } = w.push();
  await w.pass();
  await w.branches.complete(w.caller(WORKER), "feature", commit);
  w.later(61 * 60_000);
  await w.look();
  const shown = () => w.development.view(w.repo.path).silent.map((s) => s.ref);
  assert.deepEqual([shown(), w.notices.waiting(w.repo.path, WORKER)], [["feature"], 0]);
  const { project: _, revision: __, ...settings } = w.projects.of(w.repo.path);
  const set = (change: object) => w.projects.save(w.repo.path, { ...settings, ...change }, w.projects.of(w.repo.path).revision);
  set({ mode: "observe" });
  w.leads(LEAD);
  await w.look();
  assert.deepEqual([shown(), w.notices.waiting(w.repo.path, LEAD)], [["feature"], 0]);
  set({ github: false });
  await w.look();
  assert.deepEqual([shown(), w.notices.waiting(w.repo.path, LEAD)], [[], 0]);
});

test("a failure whose message may not have reached its worker is told to the leader once an hour later, until it is read or corrected", async (t) => {
  let becomes: "uncertain" | "failed" = "uncertain";
  const { sent, on, send } = journaled((who) => (who === WORKER ? becomes : "observed"));
  const w = await world(t, { wake: true, corrections: 9 }, send);
  on.ledger = w.db;
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  let engine = w.development;
  const minutes = async (n: number) => {
    sent.length = 0;
    for (let i = 0; i < n; i += 10) {
      w.later(10 * 60_000);
      await engine.pass();
    }
    return sent.slice();
  };
  const first = w.push([fails("tests", "a")]);
  assert.deepEqual(await minutes(60), [WORKER]);
  // The same result, read by another run of the engine: the worker isn't sent it again, and the leader is told in its place.
  engine = w.restart().development;
  assert.deepEqual(await minutes(180), [LEAD]);
  const [notice, ...more] = w.notices.take(w.repo.path, LEAD);
  assert.deepEqual([notice?.kind, notice?.notHeardBy, notice?.facts.commit, more], ["ci-failed", WORKER, first.commit, []]);

  // It was read, or a new commit came: the leader has nothing to find out any more.
  w.push([fails("tests", "b")]);
  assert.deepEqual(await minutes(50), [WORKER]);
  assert.deepEqual([await minutes(20), w.notices.waiting(w.repo.path, LEAD)], [[LEAD], 1]);
  assert.deepEqual([w.told().length, w.notices.waiting(w.repo.path, LEAD)], [1, 0]);
  w.push([fails("tests", "c")]);
  assert.deepEqual([await minutes(80), w.notices.waiting(w.repo.path, LEAD)], [[WORKER, LEAD], 1]);
  w.push();
  await minutes(10);
  assert.deepEqual([w.notices.waiting(w.repo.path, WORKER), w.notices.waiting(w.repo.path, LEAD)], [0, 0]);

  // One that certainly didn't arrive is sent again, as before, and is nobody else's.
  becomes = "failed";
  w.github.run(w.head(), [fails("tests", "a")]);
  const again = await minutes(60);
  assert.deepEqual([new Set(again), again.length > 1], [new Set([WORKER]), true]);
});

test("a failure that is escalated already is told to the task's next holder once, and to nobody else again", async (t) => {
  const w = await world(t, { corrections: 1 });
  const NEXT = "codex:next";
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  w.holds("task-1", WORKER);
  await w.branches.register(w.caller(WORKER), { branch: "feature", task: "task-1" });
  const all = () => [WORKER, NEXT, LEAD].map((who) => w.told(who).map((s) => s.split(" ").slice(0, 2).join(" ")));
  w.push([fails("tests", "a")]);
  await w.pass();
  w.push([fails("tests", "b")]);
  await w.pass();
  assert.deepEqual(all(), [["ci-escalated regression"], [], ["ci-escalated regression"]]);
  w.holds("task-1", NEXT);
  await w.pass();
  await w.restart().look();
  assert.deepEqual(all(), [[], ["ci-escalated regression"], []]);
  for (const jobs of [[machine("tests")], [fails("tests", "c")]]) {
    w.push(jobs);
    await w.pass();
    assert.deepEqual([w.failure().state, ...all()], ["escalated", [], [], []]);
  }
});

test("where nobody holds a branch's task and nobody leads, nobody is told to correct it until somebody does, and the owner sees it", async (t) => {
  const w = await world(t);
  w.github.run(w.main(), [passes()]);
  w.holds("task-1", WORKER);
  await w.branches.register(w.caller(WORKER), { branch: "feature", task: "task-1" });
  w.holds("task-1", null, "revoked");
  w.push([fails("tests", "a")]);
  await w.pass();
  assert.deepEqual([w.told(), w.failure().state], [[], "open"]);
  w.holds("task-1", WORKER);
  await w.pass();
  assert.equal(w.told().length, 1);
  // Whoever finished the task knows the branch best, and is told.
  w.holds("task-1", null, "completed");
  w.push([fails("tests", "b")]);
  await w.pass();
  assert.equal(w.told().length, 1);
});

test("a correction is for whoever is to make it when its message leaves and when it is read, and not for whoever was when it was written", async (t) => {
  const { sent, on, send } = journaled(() => "observed");
  const w = await world(t, { wake: true, corrections: 9 }, send);
  on.ledger = w.db;
  const tool = developmentTool(w.development, () => {});
  /** What `status` tells a session: what to do about each failure, and whether nobody holds the task. */
  const news = async (key: string) => {
    const { principal, integration } = w.caller(key);
    const said = (await tool.run({ principal, integration, idempotencyKey: "r", args: { action: "status" } } as never)) as any;
    return said.news.map((n: any) => [/^Correct it on this branch/.test(n.next), n.facts.heldBy === null, n.facts.task ?? null]);
  };
  const [correct, nobodys] = [
    [true, false, null],
    [false, true, "task-1"],
  ];
  const NEXT = "codex:next";
  const pass = async () => {
    sent.length = 0;
    w.later(11 * 60_000);
    await w.development.pass();
    return sent.slice();
  };
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  w.holds("task-1", WORKER);
  await w.branches.register(w.caller(WORKER), { branch: "feature", task: "task-1" });

  // The worker loses the task while its message is on its way.
  on.meanwhile = () => w.holds("task-1", null, "revoked");
  w.push([fails("tests", "a")]);
  assert.deepEqual([await pass(), await news(WORKER)], [[], []]);
  on.meanwhile = undefined;
  // It is the leader's then, until another session has the task: also where the leader was woken for it and reads it only now.
  assert.deepEqual(await pass(), [LEAD]);
  w.holds("task-1", NEXT);
  assert.deepEqual([w.notices.waiting(w.repo.path, LEAD), await news(LEAD)], [0, []]);
  assert.deepEqual([await pass(), await news(NEXT), await news(WORKER)], [[NEXT], [correct], []]);

  // Nobody has it again, and the leader is told of the next one. It takes the task before it reads that.
  w.holds("task-1", null, "revoked");
  w.push([fails("tests", "b")]);
  assert.deepEqual(await pass(), [LEAD]);
  w.holds("task-1", LEAD);
  assert.deepEqual([await news(LEAD), await news(NEXT)], [[correct], []]);
  // One that finds it unheld reads that.
  w.holds("task-1", null, "released");
  w.push([fails("tests", "c")]);
  assert.deepEqual([await pass(), await news(LEAD)], [[LEAD], [nobodys]]);

  // What was written down for a session that lost the task in between is its own again when it has it again.
  w.holds("task-1", WORKER);
  w.push([fails("tests", "d")]);
  assert.deepEqual(await pass(), [WORKER]);
  w.holds("task-1", null, "revoked");
  assert.deepEqual([await pass(), await news(WORKER)], [[LEAD], []]);
  w.holds("task-1", WORKER);
  await pass();
  assert.deepEqual([await news(WORKER), await news(LEAD)], [[correct], []]);
});

test("a session whose task goes and comes back is woken no sooner for it, and never again where its message may have arrived", async (t) => {
  let becomes: "observed" | "uncertain" = "observed";
  const { sent, on, send } = journaled(() => becomes);
  const w = await world(t, { wake: true, corrections: 9 }, send);
  on.ledger = w.db;
  const pass = async (minutes: number) => {
    sent.length = 0;
    w.later(minutes * 60_000);
    await w.development.pass();
    return sent.slice();
  };
  w.github.run(w.main(), [passes()]);
  w.holds("task-1", WORKER);
  await w.branches.register(w.caller(WORKER), { branch: "feature", task: "task-1" });
  const away = async () => {
    w.holds("task-1", null, "released");
    const none = await pass(1);
    w.holds("task-1", WORKER);
    return none;
  };
  w.push([fails("tests", "a")]);
  assert.deepEqual([await pass(11), await away(), await pass(1)], [[WORKER], [], []], "ten minutes after the last one, not two");
  assert.deepEqual(await pass(11), [WORKER]);
  assert.equal(w.told(WORKER).length, 1);

  becomes = "uncertain";
  w.push([fails("tests", "b")]);
  assert.deepEqual([await pass(11), await away(), await pass(11), await pass(70)], [[WORKER], [], [], []]);
  assert.deepEqual(
    w.notices.unheard(w.repo.path).map((n) => n.session),
    [WORKER],
    "nobody leads, so the owner sees that it may not have arrived",
  );
  assert.equal(w.told(WORKER).length, 1);
});

test("two checks whose names begin alike are two: the task's next holder is told of both", async (t) => {
  const w = await world(t);
  const NEXT = "codex:next";
  w.github.run(w.main(), [passes()]);
  w.holds("task-1", WORKER);
  await w.branches.register(w.caller(WORKER), { branch: "feature", task: "task-1" });
  const { commit } = w.push([{ ...machine(), name: "tests: windows" }]);
  w.github.run(commit, [machine()]);
  const checks = (who: string) => {
    const all = w.notices.take(w.repo.path, who).map((n) => [n.kind, n.facts.check]);
    return all.sort();
  };
  const both = [
    ["ci-escalated", TESTS],
    ["ci-escalated", `${TESTS}: windows`],
  ];
  await w.pass();
  assert.deepEqual(checks(WORKER), both);
  w.holds("task-1", NEXT);
  await w.pass();
  assert.deepEqual([checks(NEXT), checks(WORKER)], [both, []]);
  await w.pass();
  assert.deepEqual(checks(NEXT), [], "once");
});

test("a check that failed counts as failed, whosever it is, and those of the target's commit aren't the branch's", async (t) => {
  const w = await world(t);
  const at = (jobs: Job[]) => w.github.run(w.head(), jobs);
  w.github.run(w.main(), [passes("new"), fails("old", "always broken"), gathers()]);
  at([passes("new"), fails("old", "always broken"), gathers()]);
  const ci = async (ref = "feature") => {
    await w.pass();
    return w.branches.view(w.repo.path).branches.find((b) => b.ref === ref)!;
  };
  const one = (await ci()).ci!;
  assert.deepEqual([one.state, one.failed, one.excused, w.told()], ["failed", 2, 2, []], "the job that gathers the others is as they are");
  w.push([fails("new", "breaks"), fails("old", "always broken"), gathers()]);
  const two = (await ci()).ci!;
  assert.deepEqual([two.failed, two.excused, w.told().length], [3, 1, 1]);
  // One that has only begun is at the target's commit, and has no checks of its own.
  const begun = w.repo.branch("begun");
  w.repo.write({ "begun.txt": "not committed\n" }, begun);
  await w.branches.register(w.caller("claude:begun"), { branch: "begun" });
  const three = await ci("begun");
  assert.deepEqual([three.ci, three.startsFrom!.state, three.uncommitted!.paths], [null, "failed", 1]);
});

test("nobody is told to correct what failed at the target's commit on a branch that has nothing of its own yet", async (t) => {
  for (const named of [true, false]) {
    const w = await world(t);
    const begun = w.repo.branch("begun");
    await w.branches.register(w.caller("claude:begun"), { branch: "begun" });
    const old = w.main();
    w.github.run(old, [named ? fails("tests", "adds two numbers") : { name: "tests", conclusion: "failure", log: "something went wrong" }], "main");
    await w.pass();
    // The target goes on, and passes.
    w.repo.commit({ "docs/one.md": "two\n" }, "main goes on, corrected");
    w.github.run(w.main(), [passes()], "main");
    await w.pass();
    assert.deepEqual([w.told("claude:begun"), w.ci.view(w.repo.path)], [[], []]);
    // From its first commit on it is the branch's own.
    w.github.run(w.repo.commit({ "begun.txt": "one\n" }, "Its own", begun), [fails("tests", "adds two numbers")], "begun");
    await w.pass();
    assert.equal(w.told("claude:begun").length, 1);
  }
});

test("a failure is run again first where the owner allows it, and only as often", async (t) => {
  const w = await world(t, { reruns: 1 });
  w.github.run(w.main(), [passes()]);
  w.github.run(w.head(), [fails("tests", "sometimes")]);
  w.github.onAgain = () => [passes()];
  await w.pass();
  assert.deepEqual(w.told(), [], "it isn't told before the second answer");
  await w.pass();
  assert.deepEqual([w.failure().class, w.failure().state], ["flaky", "excused"]);
  const asked = () => w.github.calls.filter((c) => c.includes("rerun-failed-jobs")).length;
  assert.equal(asked(), 1);
  w.told();
  w.github.onAgain = null;
  const { commit } = w.push([fails("tests", "always")]);
  await w.pass();
  await w.pass();
  await w.pass();
  assert.deepEqual([w.told(), asked()], [[`ci-failed regression ${commit.slice(0, 7)}`], 2]);
  assert.match(w.failure().why, /failed it 2 times/);
});

test("a run that is asked for again and never answers holds its failure back for a while only", async (t) => {
  const w = await world(t, { reruns: 1 });
  w.github.run(w.main(), [passes()]);
  w.github.run(w.head(), [fails("tests", "a")]);
  w.github.onAgain = () => [{ name: "tests" }];
  await w.pass();
  await w.pass();
  assert.deepEqual(w.told(), []);
  w.later(AGAIN_MS);
  // Its second attempt still hangs. The first one's failure is what is known.
  await w.pass();
  assert.deepEqual(w.told(), [`ci-failed regression ${w.head().slice(0, 7)}`]);
  await w.pass();
  assert.deepEqual(w.told(), []);
  w.github.now(w.github.runs.at(-1)!, [passes()]);
  await w.pass();
  assert.deepEqual([w.failure().class, w.failure().state], ["flaky", "excused"], "what it says in the end still counts");
});

test("a run in which several jobs failed is run again once, whosever branches it is of, and only while the owner still lets it", async (t) => {
  const w = await world(t, { reruns: 1 });
  w.repo.git(["branch", "twin", "feature"]);
  await w.branches.register(w.caller("claude:twin"), { branch: "twin" });
  w.github.run(w.main(), [passes("a"), passes("b")]);
  const asked = () => w.github.calls.filter((c) => c.includes("rerun-failed-jobs")).length;
  const run = w.github.run(w.head(), [fails("a", "one"), fails("b", "two"), { name: "slow" }]);
  w.github.onAgain = () => [fails("a", "one"), fails("b", "two"), passes("slow")];
  await w.pass();
  assert.deepEqual([asked(), w.told()], [0, []], "one that is still running can't be run again");
  w.github.now(run, [fails("a", "one"), fails("b", "two"), passes("slow")]);
  for (let i = 0; i < 4; i++) await w.pass();
  assert.deepEqual([asked(), run.attempts.length, w.told().length, w.told("claude:twin").length], [1, 2, 2, 2]);

  // The owner turns it off between the decision and the request.
  w.push([fails("a", "one")]);
  const { project: _, revision, ...settings } = w.projects.of(w.repo.path);
  const settle = w.ci.settle.bind(w.ci);
  w.ci.settle = (...args) => {
    const again = settle(...args);
    if (again.length) w.projects.save(w.repo.path, { ...settings, reruns: 0 }, revision);
    return again;
  };
  for (let i = 0; i < 3; i++) await w.pass();
  assert.deepEqual([asked(), w.told().length], [1, 1], "nothing is asked, and the failure is told as it is");
});

test("where agents only are observed, no run is ever asked for again", async (t) => {
  const w = await world(t, { reruns: 1 });
  const { project: _, revision, ...settings } = w.projects.of(w.repo.path);
  w.projects.save(w.repo.path, { ...settings, mode: "observe" }, revision);
  w.github.run(w.main(), [passes()]);
  w.github.run(w.head(), [fails("tests", "a")]);
  for (let i = 0; i < 3; i++) await w.pass();
  assert.deepEqual([w.github.calls.filter((c) => c.includes("rerun")).length, w.failure().class, w.told()], [0, "regression", []]);
});

test("a test that fails now and then, at one commit after another, is told of only so often", async (t) => {
  const w = await world(t, { corrections: 3 });
  w.leads(LEAD);
  w.github.run(w.main(), [passes()]);
  const said: string[] = [];
  let leader = 0;
  for (let i = 0; i < 8; i++) {
    const { run } = w.push([fails("tests", "sometimes")]);
    await w.pass();
    said.push(...w.told().map((s) => s.split(" ")[0]!));
    // The leader isn't there at first: what was withdrawn before they looked wasn't told to them.
    if (i > 4) leader += w.told(LEAD).length;
    w.github.again(run!, [passes()]);
    await w.pass();
    w.told();
  }
  assert.deepEqual(said, ["ci-failed", "ci-failed", "ci-failed", "ci-escalated"]);
  assert.equal(leader, 1);
});

test("a request that fails in the middle loses nothing that was read before it, and every page of the jobs is read", async (t) => {
  const w = await world(t);
  w.repo.branch("other", { "two.txt": "2\n" });
  await w.branches.register(w.caller("claude:other"), { branch: "other" });
  w.github.run(w.main(), [passes()]);
  const first = w.github.run(w.head(), [...Array.from({ length: 130 }, (_, i) => passes(`part ${i}`)), fails("tests", "a")]);
  const second = w.github.run(w.repo.head("other"), [fails("tests", "b")]);
  // The newest is read first. The one after it is refused once.
  let refused = 0;
  w.github.refuses = (request) => (request.includes(`/runs/${first.id}/jobs`) && refused++ === 0 ? "HTTP 502" : null);
  await w.pass();
  assert.deepEqual([refused, w.told("claude:other")], [1, []], String(second.id));
  w.later(60_000);
  await w.pass();
  assert.deepEqual([w.told().length, w.told("claude:other").length], [1, 1]);
  assert.equal(w.ci.summary(w.repo.path, w.head())!.passed, 130);
});

test("a result of a commit the branch has left tells nobody anything", async (t) => {
  const w = await world(t);
  w.github.run(w.main(), [passes()]);
  const left = w.head();
  const slow = w.github.run(left, [{ name: "tests" }]);
  await w.pass();
  w.push([passes()]);
  w.github.now(slow, [fails("tests", "a")]);
  await w.pass();
  assert.deepEqual([w.told(), w.ci.view(w.repo.path)], [[], []]);
});

test("a failure is told only while its branch is at the commit that failed, also between a look and the next reading of the checks", async (t) => {
  const w = await world(t);
  w.github.run(w.main(), [passes()]);
  w.github.run(w.head(), [fails("tests", "a")]);
  await w.pass();
  const { commit } = w.push([fails("tests", "b")]);
  await w.branches.observe(w.repo.path);
  assert.deepEqual([w.notices.waiting(w.repo.path, WORKER), w.told()], [0, []]);
  await w.pass();
  assert.deepEqual(w.told(), [`ci-failed regression ${commit.slice(0, 7)}`], "and not the one before it either");
});

test("a job that only repeats that others failed isn't a failure of its own, and other branches hear nothing", async (t) => {
  const w = await world(t);
  w.repo.branch("other", { "two.txt": "2\n" });
  await w.branches.register(w.caller("claude:other"), { branch: "other" });
  w.github.run(w.main(), [passes(), passes("check")]);
  w.github.run(w.head(), [fails("tests", "a"), gathers()]);
  w.github.run(w.repo.head("other"), [passes(), passes("check")]);
  await w.pass();
  assert.deepEqual([w.ci.view(w.repo.path).map((f) => f.check), w.told("claude:other")], [[TESTS], []]);
  // One that only had to wait for a machine, and says nothing anybody could read, is a failure of its own.
  w.github.run(w.repo.head("other"), [fails("tests", "b"), { ...fails("package"), from: 90, to: 95 }]);
  await w.pass();
  assert.deepEqual(
    w.told("claude:other").map((s) => s.split(" ")[0]),
    ["ci-failed", "ci-failed"],
  );
});

test("a restart in the middle tells nothing twice and asks for no second run", async (t) => {
  const w = await world(t, { reruns: 1 });
  w.github.run(w.main(), [passes()]);
  w.github.run(w.head(), [fails("tests", "a")]);
  w.github.onAgain = () => [fails("tests", "a")];
  await w.pass();
  for (let i = 0; i < 3; i++) await w.restart().look();
  assert.equal(w.github.calls.filter((c) => c.includes("rerun-failed-jobs")).length, 1);
  assert.equal(w.db.prepare("SELECT count(*) n FROM development_notices WHERE kind = 'ci-failed'").get()!.n, 1);
});

test("a source that fails is left alone for longer each time, and what is known stands", async (t) => {
  const w = await world(t);
  w.github.run(w.head(), [passes()]);
  await w.pass();
  w.github.down = "HTTP 403: API rate limit exceeded";
  const before = w.github.calls.length;
  for (let i = 0; i < 30; i++) await w.pass();
  assert.ok(w.github.calls.length - before < 8, `${w.github.calls.length - before} requests in half an hour`);
  assert.match(w.ci.trouble(w.repo.path)!, /rate limit/);
  assert.equal(w.ci.summary(w.repo.path, w.head())!.state, "passed");
  w.github.down = null;
  w.later(30 * 60_000);
  await w.pass();
  assert.equal(w.ci.trouble(w.repo.path), null);
});

test("a log that is gone holds up no other, and a pull request is linked to its branch", async (t) => {
  const w = await world(t);
  w.github.pulls = [
    { number: 7, ref: "feature" },
    { number: 8, ref: "main", repository: "someone/fork" },
  ];
  w.github.run(w.main(), [passes("a"), passes("b")]);
  const run = w.github.run(w.head(), [fails("a", "lost"), fails("b", "kept")]);
  w.github.lost.add(String(jobId(run, 0, 0)));
  for (let i = 0; i < 4; i++) await w.pass();
  assert.deepEqual(
    w.ci
      .view(w.repo.path)
      .map((f) => [f.check, f.evidence])
      .sort(),
    [
      ["CI / a", []],
      ["CI / b", ["kept"]],
    ],
  );
  assert.equal(w.branches.row(w.repo.path, "feature")!.pull, 7);
});

test("two projects that are clones of one repository are each given its runs, also one asked for by name", async () => {
  let now = 1_000_000_000_000;
  const github = new FakeGithub(() => now);
  const [source, commit, old] = [github.source(), "a".repeat(40), "b".repeat(40)];
  github.run(old, [fails("tests", "an old one")]);
  for (let i = 0; i < 100; i++) github.run("c".repeat(40), [passes()]);
  const run = github.run(commit, [fails("tests", "adds two numbers")]);
  const given = async (project: string) => (await source.runs(project, [commit, old], () => true)).map((r) => `${r.commit[0]} ${r.state}`);
  assert.deepEqual(await given("C:/one"), ["a failed", "b failed"]);
  assert.deepEqual(await given("C:/two"), ["a failed", "b failed"], "what the first was given isn't used up");
  assert.deepEqual([await given("C:/one"), await given("C:/two")], [[], []]);
  source.forget("C:/one");
  now += 60 * 60_000;
  assert.deepEqual([await given("C:/one"), await given("C:/two")], [["a failed", "b failed"], []], "one that couldn't be kept is given again, to that one");
  github.again(run, [passes()]);
  assert.deepEqual(
    [await given("C:/one"), await given("C:/two")],
    [
      ["a failed", "a passed"],
      ["a failed", "a passed"],
    ],
  );
});

test("an unchanged run is read once, and with GitHub off nothing is asked", async (t) => {
  const w = await world(t);
  w.github.run(w.head(), [passes()]);
  w.github.run(w.main(), [passes()]);
  await w.pass();
  const before = w.github.calls.length;
  await w.pass();
  assert.equal(w.github.calls.length - before, 2, "the list of runs, and the pull requests");
  const { project: _, revision, ...settings } = w.projects.of(w.repo.path);
  w.projects.save(w.repo.path, { ...settings, github: false }, revision);
  await w.pass();
  assert.equal(w.github.calls.length - before, 2);
});

const rerun = (request: string) => request.includes("rerun-failed-jobs");
for (const [change, stops] of [
  [{ github: false }, () => true],
  [{ mode: "off" }, () => true],
  [{ mode: "observe" }, rerun], // it goes on reading, and changes nothing there
  [{ reruns: 0 }, rerun],
] as Array<[Partial<DevelopmentSettings>, (request: string) => boolean]>)
  test(`once the owner says ${JSON.stringify(change)}, at whichever moment of a pass, no request it forbids leaves any more`, async (t) => {
    const w = await world(t, { reruns: 1 });
    const { project: _, revision: __, ...settings } = w.projects.of(w.repo.path);
    const set = (to: object) => w.projects.save(w.repo.path, { ...settings, ...to }, w.projects.of(w.repo.path).revision);
    const pass = () => {
      w.later(60_000);
      return w.ci.pass(w.repo.path);
    };
    w.github.run(w.main(), [passes()]);
    await w.pass();
    const moments = new Set<string>();
    // Each round turns it off one moment later than the one before, until a pass has no such moment.
    for (let turn = 0, went = true; went; turn++) {
      // Two pages of jobs, two logs, and a run that isn't among the latest hundred, so it is asked for by name.
      const { commit } = w.push([...Array.from({ length: 120 }, (_, i) => passes(`part ${i}`)), fails(`one ${turn}`, "a"), fails(`two ${turn}`, "b")]);
      for (let i = 0; i < 100; i++) w.github.run("c".repeat(40), [passes()]);
      w.github.run(w.main(), [passes()]); // always there, so that every round has the same moments
      await w.branches.observe(w.repo.path);
      const before = w.github.calls.length;
      let [seen, from] = [0, -1];
      w.github.at = (moment) => {
        if (seen++ !== turn) return;
        moments.add(moment.replace(/\w*\d\w*/g, "#"));
        from = w.github.calls.length;
        set(change);
      };
      await pass();
      w.github.at = null;
      went = from >= 0;
      if (went) assert.deepEqual(w.github.calls.slice(from).filter(stops), [], `at moment ${turn}`);
      set({});
      // What it hadn't read whole is read once it is on again, and nothing that was is asked for twice.
      const open = () => w.db.prepare("SELECT name FROM development_failures WHERE commit_id = ? AND closed_at IS NULL ORDER BY name").all(commit);
      for (let i = 0; i < 3 && open().length < 2; i++) await pass();
      assert.deepEqual(
        open().map((r) => r.name),
        [`CI / one ${turn}`, `CI / two ${turn}`],
        `at moment ${turn}`,
      );
      assert.equal(w.ci.summary(w.repo.path, commit)!.passed, 120, `at moment ${turn}`);
      assert.ok(w.github.calls.slice(before).filter(rerun).length <= 1, "one rerun at most");
    }
    // Which repository, the latest runs, those of one commit, jobs, a log, the pull requests, and a rerun.
    assert.equal(moments.size, 7, [...moments].join("\n"));
  });

test("a limit on reruns that the owner lowers holds for the rerun that was just decided", async (t) => {
  const w = await world(t, { reruns: 2 });
  w.github.run(w.main(), [passes("a")]);
  w.push([fails("a", "one")]);
  const asked = () => w.github.calls.filter((c) => c.includes("rerun-failed-jobs")).length;
  const { project: _, revision, ...settings } = w.projects.of(w.repo.path);
  const settle = w.ci.settle.bind(w.ci);
  w.ci.settle = (...args) => {
    const again = settle(...args);
    if (again.length && asked() === 1) w.projects.save(w.repo.path, { ...settings, reruns: 1 }, revision);
    return again;
  };
  for (let i = 0; i < 5; i++) await w.pass();
  assert.equal(w.projects.of(w.repo.path).reruns, 1);
  assert.deepEqual([asked(), w.told().length], [1, 1]);
});

const RUN: Outcome = { name: "CI / tests", commit: "c", conclusion: "failure", step: "Tests", evidence: ["a"], machine: null };
const NONE: Known = { passedAgain: false, failures: 1, target: null };
const target = (passed: boolean, more: Partial<Outcome> = {}) => ({ ...RUN, ...more, passed });
for (const [what, run, known, expected] of [
  ["another attempt passed", {}, { passedAgain: true }, "flaky"],
  ["it never began", { conclusion: "startup_failure" }, {}, "infrastructure"],
  ["it failed at checkout", { step: "Run actions/checkout@v4", evidence: [] }, {}, "infrastructure"],
  ["the machine was lost", { machine: "The runner has received a shutdown signal." }, {}, "infrastructure"],
  ["the target fails the same", {}, { target: target(false) }, "pre-existing"],
  ["the target fails another test", { evidence: ["a", "b"] }, { target: target(false, { evidence: ["b"] }) }, "regression"],
  ["the target fails, and nothing says at what", {}, { target: target(false, { evidence: [] }) }, "unknown"],
  ["both fail, and neither says at what", { evidence: [] }, { target: target(false, { evidence: [] }) }, "unknown"],
  ["neither log was read", { evidence: null, step: null }, { target: target(false, { evidence: null, step: null }) }, "unknown"],
  ["the target passes", {}, { target: target(true) }, "regression"],
  ["it ran out of time", { conclusion: "timed_out" }, { target: target(true) }, "unknown"],
  ["the target has no result", {}, {}, "unknown"],
] as const)
  test(`${what}: ${expected}`, () => assert.equal(classify({ ...RUN, ...run } as Outcome, { ...NONE, ...known } as Known).class, expected));

test("a log gives the names of what failed, without colours, times or the runner's own line", () => {
  const log = [
    "tests (1)\tUNKNOWN STEP\t2026-12-27T06:36:36.7586836Z \u001b[31m✖ adds two numbers (200.1862ms)\u001b[39m",
    "tests (1)\tUNKNOWN STEP\t2026-12-27T06:36:36.7617064Z ✖ failing tests:",
    "2026-12-27T06:36:36.7618050Z ✖ adds two numbers (1.5s)",
    "2026-12-27T06:36:36.8469007Z read ECONNRESET",
    "2026-12-27T06:36:36.8469007Z src/a.ts(3,4): error TS2322: Type 'string' is not assignable",
    "2026-12-27T06:36:36.8469007Z ##[error]Process completed with exit code 1.",
  ].join("\n");
  assert.deepEqual(readLog(log), {
    named: ["adds two numbers", "src/a.ts(3,4): error TS2322: Type 'string' is not assignable"],
    machine: null,
    repeats: false,
  });
  assert.equal(readLog(gathers().log!).repeats, true);
  assert.equal(readLog("##[group]Run npm test\n##[endgroup]\nafter a failure").repeats, false);
  assert.equal(readLog("npm error code ECONNRESET\n##[error]Process completed with exit code 1.").machine, "npm error code ECONNRESET");
});

test("the repository comes from the project's own remote", () => {
  for (const remote of ["https://github.com/example/project.git", "git@github.com:example/project.git", "https://github.com/example/project"])
    assert.equal(repositoryOf(remote), "example/project");
  for (const remote of [null, "https://gitlab.com/example/project.git", "C:\\repo"]) assert.equal(repositoryOf(remote), null);
});
