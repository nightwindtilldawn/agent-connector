// Whose a blocker is, is decided when its worker reports it, from the answers that stand then (docs/adr/0007-team-
// coordination-loop.md, "A blocked worker waits for somebody else"). An answer by message stands once its session's
// client has started on it, and from then on for good. One that is only with the client is no answer yet: it settles
// nothing, begins nothing anew and lets nothing in, whatever becomes of it later. So nothing a decision rested on is
// ever taken away again, and nothing has to be put right afterwards.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { engine, LEAD, OTHER, type Setup, task, WORKER } from "./team-engine.ts";

// Nobody writes a file here, so git isn't asked about the empty folder (see test/team-owes-histories.test.ts).
mock.method(WorkspaceSnapshots.prototype, "snapshot", async () => "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
for (const reads of ["changed", "paths", "diff"] as const) mock.method(WorkspaceSnapshots.prototype, reads, async () => []);
for (const writes of ["keep", "tidy"] as const) mock.method(WorkspaceSnapshots.prototype, writes, () => {});

async function within(run: (s: Setup) => Promise<void>) {
  const s = await engine();
  try {
    await run(s);
  } finally {
    await s.close();
  }
}
const KEY = "There is no key.";
const says = (s: Setup, claim: string, blocker = KEY) => s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker });
const count = (s: Setup, sql: string) => Number(s.db.prepare(`SELECT count(*) AS n FROM ${sql}`).get()!.n);
/** Whose the task's blocker is, as the owner's list has it: "answered" is the owner's, because an answer didn't settle it. */
const listed = (s: Setup, run: string) => s.workClaims.runTasks(run).map((t) => t.listed?.last ?? null);
const answers = (s: Setup) =>
  (s.db.prepare("SELECT how, state FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id").all() as Array<{ how: string; state: string }>).map(
    (f) => `${f.how} ${f.state}`,
  );
/** How many blockers the leader was told of, by a wake-up that arrived or its own read. */
const told = (s: Setup) => count(s, "(SELECT DISTINCT blocker FROM team_blockers_tellings)");
const grounds = (s: Setup) =>
  (s.db.prepare("SELECT ground FROM team_blockers_facts WHERE kind = 'escalated' ORDER BY id").all() as Array<{ ground: string | null }>).map((e) =>
    e.ground === null ? null : (JSON.parse(e.ground) as number[]).length,
  );
/** The journal learns what became of a message, as the messenger records it. */
const becomes = (s: Setup, message: string, state: string) => s.db.prepare("UPDATE agent_messages SET state = ? WHERE id = ?").run(state, message);
const stateOf = (s: Setup, message: string) => (s.db.prepare("SELECT state FROM agent_messages WHERE id = ?").get(message) as { state: string }).state;

/** A worker that reported its task blocked, and a leader that was told of it and ended its turn without an answer. */
async function blocked(s: Setup) {
  const { run, ids } = await s.planned([task("one")]);
  await s.quiet();
  const claim = await s.accept(ids.one!, WORKER);
  await says(s, claim);
  await s.quiet();
  return { run, claim };
}
const SERVER = "The test server is down.";
const DISK = "The disk is full.";
const escalations = (s: Setup) => count(s, "team_blockers_facts WHERE kind = 'escalated'");
/** What is recorded, whose the blocker is, whether the worker waits, and what the owner's list says. */
const stands = (s: Setup, run: string) => [answers(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting"), listed(s, run)];
/** The owner's message, which is with the worker's client and hasn't been started on: no answer yet. */
async function withClient(s: Setup, text = "Go on.") {
  const was = answers(s);
  s.during.queued = true;
  const { id } = await s.writes(WORKER, text);
  s.during.queued = false;
  assert.deepEqual([stateOf(s, id as string), answers(s)], ["queued", was]);
  return id as string;
}
/** The owner's message that the worker's client started on at once: an answer to what the worker reported last. */
async function started(s: Setup, text = "Go on.") {
  const { id } = await s.writes(WORKER, text);
  assert.equal(stateOf(s, id as string), "observed");
  return id as string;
}
const FATES = ["failed", "expired", "denied"] as const;

for (const never of FATES)
  test(`the owner's message was only with the client when the same blocker came back, and then ${never}: it never was an answer, and its leader's answer counts`, () =>
    within(async (s) => {
      const { run, claim } = await blocked(s);
      const id = await withClient(s);
      assert.equal(count(s, "team_blockers_waiting"), 1, "the worker still waits");
      await says(s, claim);
      // Nothing came back after an answer: the same report again is no news, and nothing is the owner's.
      assert.deepEqual([count(s, "team_blockers_owners"), grounds(s), listed(s, run)], [0, [], [null]]);
      becomes(s, id, never);
      assert.deepEqual(stands(s, run), [[], 0, 1, [null]]);
      for (let i = 0; i < 3; i++) await s.tick();
      assert.deepEqual(stands(s, run).slice(0, 3), [[], 0, 1]);
      await s.say(LEAD, WORKER);
      assert.deepEqual(stands(s, run), [["m stands"], 0, 0, [null]]);
      // Said again after that, the leader's answer didn't settle it, and it is the owner's.
      await says(s, claim);
      assert.deepEqual([count(s, "team_blockers_owners"), grounds(s), listed(s, run)], [1, [1], ["answered"]]);
    }));

test("its client starts on the owner's message after the same blocker was reported again: it was written before that report, so it is no answer to it, and the worker still waits", () =>
  within(async (s) => {
    const { run, claim } = await blocked(s);
    const id = await withClient(s);
    await says(s, claim);
    becomes(s, id, "observed");
    assert.deepEqual(stands(s, run), [[], 0, 1, [null]]);
  }));

test("the owner's message that its client started on, and the same blocker again: it is the owner's, and stays so whatever is written of the message afterwards", () =>
  within(async (s) => {
    const { run, claim } = await blocked(s);
    const id = await started(s);
    assert.deepEqual(stands(s, run).slice(0, 3), [["o stands"], 0, 0]);
    await says(s, claim);
    const owners = [["o stands"], 1, 1, ["answered"]];
    assert.deepEqual([stands(s, run), grounds(s)], [owners, [1]]);
    // While it is the owner's, the leader's message is no answer, whatever time passes.
    for (let i = 0; i < 3; i++) await s.tick();
    await s.say(LEAD, WORKER);
    assert.deepEqual(stands(s, run), owners);
    for (const never of FATES) {
      becomes(s, id, never);
      assert.deepEqual([stands(s, run), grounds(s)], [owners, [1]], never);
    }
    assert.throws(() => s.db.prepare("UPDATE team_blockers_facts SET state = 'failed' WHERE kind = 'answer'").run(), /What arrived stays so/);
  }));

test("two answers didn't settle it: both are what the escalation rests on", () =>
  within(async (s) => {
    const { run, claim } = await blocked(s);
    await started(s);
    await started(s, "And this.");
    await says(s, claim);
    assert.deepEqual([stands(s, run), grounds(s)], [[["o stands", "o stands"], 1, 1, ["answered"]], [2]]);
  }));

test("while the owner's message is only with the client, the leader is told of the blocker as of any other", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one")]);
    await s.quiet();
    const claim = await s.accept(ids.one!, WORKER);
    await says(s, claim);
    await withClient(s);
    await says(s, claim);
    await s.quiet();
    assert.deepEqual([count(s, "team_blockers_owners"), escalations(s), told(s)], [0, 0, 1]);
  }));

/** A blocker that is the owner's by the count: the third one of its task, after its leader was told of two. */
async function third(s: Setup) {
  const c = await blocked(s);
  await says(s, c.claim, SERVER);
  await s.quiet();
  await says(s, c.claim, DISK);
  assert.deepEqual([count(s, "team_blockers_owners"), grounds(s), listed(s, c.run)], [1, [null], ["answered"]]);
  return c;
}

test("what is the owner's by the count is ended by the owner's message once its client has started on it, and not before", () =>
  within(async (s) => {
    const { run } = await third(s);
    const id = await withClient(s);
    assert.deepEqual(stands(s, run), [[], 1, 1, ["answered"]]);
    becomes(s, id, "observed");
    assert.deepEqual(stands(s, run).slice(0, 3), [["o stands"], 0, 0]);
  }));

for (const never of FATES)
  test(`what is the owner's by the count stays so when the owner's message ${never}: it was never an answer`, () =>
    within(async (s) => {
      const { run } = await third(s);
      const id = await withClient(s);
      becomes(s, id, never);
      assert.deepEqual(stands(s, run), [[], 1, 1, ["answered"]]);
      await s.tick();
      assert.deepEqual(listed(s, run), ["answered"]);
    }));

// Codex round 16, blocking 1, and round 17, blockings 1 and 2: an owner's message that counted while it was only with
// the client began the leader's allowance anew, and nothing put that right when it failed. It no longer counts then.
for (const fate of [...FATES, "observed"] as const)
  test(`an owner's message that is only with the client doesn't begin the leader's allowance anew: the third blocker is the owner's at once, and stays so when the message is ${fate}`, () =>
    within(async (s) => {
      const { run, claim } = await blocked(s);
      await says(s, claim, SERVER);
      await s.quiet();
      assert.equal(told(s), 2);
      const id = await withClient(s, "It is up again.");
      await says(s, claim, DISK);
      const owners = [[], 1, 1, ["answered"]];
      assert.deepEqual([stands(s, run), grounds(s)], [owners, [null]]);
      // The same blocker again, as Codex's round 17 had it: nothing changes.
      await says(s, claim, DISK);
      assert.deepEqual([stands(s, run), grounds(s)], [owners, [null]]);
      // Whatever becomes of the message: it was written before this report, so it is no answer to it either.
      becomes(s, id, fate);
      assert.deepEqual([stands(s, run), grounds(s)], [owners, [null]]);
      for (let i = 0; i < 3; i++) await s.tick();
      await s.say(LEAD, WORKER);
      assert.deepEqual(stands(s, run), owners);
      // The owner's answer that arrives ends it, as it ends any other.
      await started(s, "Clear the cache.");
      assert.deepEqual(stands(s, run).slice(0, 3), [["o stands"], 0, 0]);
    }));

test("an owner's message that its client started on begins the leader's allowance anew: the next blocker is its leader's", () =>
  within(async (s) => {
    const { run, claim } = await blocked(s);
    await says(s, claim, SERVER);
    await s.quiet();
    await started(s, "It is up again.");
    await says(s, claim, DISK);
    assert.deepEqual([stands(s, run).slice(0, 3), escalations(s)], [[["o stands"], 0, 1], 0]);
    await s.quiet();
    await s.say(LEAD, WORKER);
    assert.deepEqual(stands(s, run).slice(0, 3), [["o stands", "m stands"], 0, 0]);
  }));

// Codex round 15, blocking 1: two reasons for the task to be the owner's, of which one was taken away later.
test("a blocker that came back after an answer that arrived is the owner's, whatever becomes of another message that is only with the client", () =>
  within(async (s) => {
    const { run, claim } = await blocked(s);
    await started(s, "Take the key from the vault.");
    await says(s, claim, SERVER);
    const second = await withClient(s, "It is up again.");
    await says(s, claim, SERVER);
    assert.deepEqual([stands(s, run).slice(0, 3), grounds(s)], [[["o stands"], 0, 1], []]);
    // The first blocker comes back, though its answer arrived.
    await says(s, claim);
    const owners = [["o stands"], 1, 1, ["answered"]];
    assert.deepEqual([stands(s, run), grounds(s)], [owners, [1]]);
    becomes(s, second, "failed");
    assert.deepEqual([stands(s, run), grounds(s)], [owners, [1]]);
    for (let i = 0; i < 3; i++) await s.tick();
    await s.say(LEAD, WORKER);
    assert.deepEqual(stands(s, run), owners);
  }));

test("what an escalation rests on is never changed afterwards", () =>
  within(async (s) => {
    const { claim } = await blocked(s);
    await started(s);
    await says(s, claim);
    assert.throws(() => s.db.prepare("UPDATE team_blockers_facts SET ground = NULL WHERE kind = 'escalated'").run(), /never changes/);
    assert.deepEqual(grounds(s), [1]);
  }));

test("with Team switched off in between, what becomes of a message changes nothing of Team's", () =>
  within(async (s) => {
    const { claim } = await blocked(s);
    await started(s);
    await says(s, claim);
    const [fails, starts] = [await withClient(s), await withClient(s, "And this.")];
    s.workClaims.setSettings(s.project, { mode: "ask", team: "off" });
    await s.timers();
    const rows = () =>
      JSON.stringify(
        (s.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'team_%' ORDER BY name").all() as Array<{ name: string }>).map(
          ({ name }) => [name, s.db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all()],
        ),
      );
    const before = rows();
    becomes(s, fails, "failed");
    becomes(s, starts, "observed");
    assert.equal(rows(), before);
    assert.deepEqual(answers(s), ["o stands"]);
  }));

// A leader's message is no answer to a blocker that is the owner's. Whether it is, is asked when the leader's message
// starts, as things stand then. An owner's message that is only with the client changes nothing of that.
/** What a worker that goes on would move: the wake-ups to it, and the run's turns. */
const moved = (s: Setup, run: string) => [count(s, `team_wakes WHERE recipient = '${WORKER}'`), s.teamRuns.run(run)!.turnsUsed];
async function restarted(s: Setup) {
  await s.stop().catch(() => {});
  await s.restart();
  await s.timers();
}

test("the leader's message that comes while the owner's is only with the client: it is no answer to what is the owner's, before or after the owner's message fails, and the worker isn't woken, also after a restart", () =>
  within(async (s) => {
    const { run } = await third(s);
    const id = await withClient(s);
    await s.say(LEAD, WORKER);
    const now = [[], 1, 1, ["answered"]];
    assert.deepEqual(stands(s, run), now);
    becomes(s, id, "failed");
    assert.deepEqual(stands(s, run), now);
    const was = moved(s, run);
    for (let i = 0; i < 4; i++) await s.tick();
    assert.deepEqual([stands(s, run), moved(s, run)], [now, was]);
    await restarted(s);
    for (let i = 0; i < 4; i++) await s.tick();
    assert.deepEqual([stands(s, run), moved(s, run)], [now, was]);
  }));

test("the owner's message that its client started on ends what was the owner's: the leader's answer after it stands", () =>
  within(async (s) => {
    const { run } = await third(s);
    await started(s);
    await s.say(LEAD, WORKER);
    for (let i = 0; i < 4; i++) await s.tick();
    assert.deepEqual(stands(s, run), [["o stands", "m stands"], 0, 0, [null]]);
  }));

test("a blocker that wasn't the owner's: the leader's answer counts while the owner's message is only with the client, and stays when that fails", () =>
  within(async (s) => {
    const { run } = await blocked(s);
    const id = await withClient(s);
    await s.say(LEAD, WORKER);
    assert.deepEqual(stands(s, run), [["m stands"], 0, 0, [null]]);
    becomes(s, id, "failed");
    assert.deepEqual(stands(s, run), [["m stands"], 0, 0, [null]]);
  }));

// The journal learns that a client started on a message at its pass. A worker that reports in between has it asked
// first, about its own messages and the wake-ups to its run's leader, and nobody else's: what came back after an answer
// the client had started on came back after an answer.
test("the worker reports the same blocker again right after its client started on the owner's message, before any pass: it came back after an answer", () =>
  within(async (s) => {
    const { run, claim } = await blocked(s);
    const id = await withClient(s);
    // Another session's message that its client started on is none of this report's business.
    s.during.queued = true;
    const { id: other } = await s.writes(OTHER, "And you?");
    s.during.queued = false;
    s.starts(id);
    s.starts(other as string);
    assert.deepEqual([stateOf(s, id), answers(s)], ["queued", []], "nobody has asked the client yet");
    await says(s, claim);
    assert.deepEqual([stateOf(s, id), stateOf(s, other as string)], ["observed", "queued"]);
    assert.deepEqual([stands(s, run), grounds(s)], [[["o stands"], 1, 1, ["answered"]], [1]]);
  }));

test("with Team off, or while no worker of a run waits, a change to the ledger asks the journal nothing", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one")]);
    await s.quiet();
    const claim = await s.accept(ids.one!, WORKER);
    s.during.queued = true;
    const { id: first } = await s.writes(WORKER);
    s.during.queued = false;
    s.starts(first as string);
    await s.call(WORKER, "report_progress", { claim, note: "Going on." });
    assert.equal(stateOf(s, first as string), "queued", "nobody waits: the pass will hear of it");
    await says(s, claim, SERVER);
    assert.equal(stateOf(s, first as string), "queued", "nor before the first blocker, which nothing came before");
    await says(s, claim, SERVER);
    assert.equal(stateOf(s, first as string), "observed", "a worker waits: every change to the ledger asks first");
    const second = await withClient(s, "And this.");
    s.workClaims.setSettings(s.project, { mode: "ask", team: "off" });
    s.starts(second);
    await s.call(WORKER, "report_progress", { claim, note: "Still here." });
    assert.equal(stateOf(s, second), "queued", "Team is off: the pass will hear of it");
  }));
