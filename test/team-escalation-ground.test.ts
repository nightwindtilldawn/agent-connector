// An escalation rests on what it was made for, and falls with it (docs/adr/0007-team-coordination-loop.md, "A blocked
// worker waits for somebody else"). A blocker that comes back after an answer is the owner's to settle. The owner's
// message counts as an answer once its session's client has it, and can still turn out never to have arrived: then it
// answered nothing, so nothing came back after it, and the blocker is its leader's again. An escalation that rests on
// how many blockers the leader was told of can't be taken back by anything that happens to an answer.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { engine, LEAD, type Setup, task, WORKER } from "./team-engine.ts";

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
/** The owner's message is with the worker's client, which hasn't shown it yet; and the worker says the same again. */
async function comesBack(s: Setup, messages = 1) {
  const c = await blocked(s);
  const sent: string[] = [];
  for (let i = 0; i < messages; i++) sent.push((await s.writes(WORKER, `Go on. ${i}`)).id as string);
  assert.deepEqual([sent.map((id) => stateOf(s, id)), answers(s)], [sent.map(() => "queued"), sent.map(() => "o stands")]);
  assert.equal(count(s, "team_blockers_waiting"), 0, "the answer stands, so the worker waits for nothing");
  await says(s, c.claim);
  assert.deepEqual([count(s, "team_blockers_owners"), grounds(s), listed(s, c.run)], [1, [messages], ["answered"]]);
  return { ...c, sent };
}

for (const never of ["failed", "expired", "denied"] as const)
  test(`the owner's message was with the client when the same blocker came back, and then ${never}: the blocker isn't the owner's any more, and its leader's answer counts`, () =>
    within(async (s) => {
      const { run, sent } = await comesBack(s);
      const causes = s.causes("task-blocked").length;
      becomes(s, sent[0]!, never);
      assert.deepEqual([answers(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")], [["o failed"], 0, 1]);
      await s.tick();
      // All is as it was before the owner wrote: its leader has been told of this blocker, once, and is to answer it.
      for (let i = 0; i < 3; i++) await s.tick();
      assert.deepEqual([listed(s, run), s.causes("task-blocked").length, count(s, "team_wakes WHERE state IN ('waiting', 'sending')")], [[null], causes, 0]);
      await s.say(LEAD, WORKER);
      assert.deepEqual([answers(s), count(s, "team_blockers_waiting"), listed(s, run)], [["o failed", "m stands"], 0, [null]]);
      // Said again after that, it is judged afresh: the leader's answer didn't settle it, and that answer stands.
      await says(s, s.db.prepare("SELECT claim FROM team_blockers").get()!.claim as string);
      assert.deepEqual([count(s, "team_blockers_owners"), grounds(s), listed(s, run)], [1, [1, 1], ["answered"]]);
    }));

test("a leader that hadn't been told when the blocker became the owner's is told of it once the owner's message never arrived", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    await s.quiet();
    const claim = await s.accept(ids.one!, WORKER);
    await says(s, claim);
    const { id } = await s.writes(WORKER);
    await says(s, claim);
    await s.quiet();
    assert.deepEqual([count(s, "team_blockers_owners"), listed(s, run), told(s)], [1, ["answered"], 0]);
    becomes(s, id as string, "failed");
    await s.quiet();
    assert.deepEqual([count(s, "team_blockers_owners"), listed(s, run), told(s)], [0, [null], 1]);
    await s.say(LEAD, WORKER);
    assert.deepEqual([answers(s), count(s, "team_blockers_waiting"), listed(s, run)], [["o failed", "m stands"], 0, [null]]);
  }));

test("while the owner's message stands, the escalation stands: the leader's answer doesn't count, whatever time passes", () =>
  within(async (s) => {
    const { run } = await comesBack(s);
    for (let i = 0; i < 3; i++) await s.tick();
    await s.say(LEAD, WORKER);
    assert.deepEqual([answers(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting"), listed(s, run)], [["o stands"], 1, 1, ["answered"]]);
  }));

test("two answers didn't settle it: the escalation holds while one of them stands, and falls with the last", () =>
  within(async (s) => {
    const { run, sent } = await comesBack(s, 2);
    becomes(s, sent[0]!, "failed");
    assert.deepEqual([answers(s), count(s, "team_blockers_owners"), listed(s, run)], [["o failed", "o stands"], 1, ["answered"]]);
    becomes(s, sent[1]!, "expired");
    assert.deepEqual([answers(s), count(s, "team_blockers_owners")], [["o failed", "o failed"], 0]);
    await s.tick();
    assert.notEqual(listed(s, run)[0], "answered");
  }));

const SERVER = "The test server is down.";
/**
 * The owner's first answer arrived and the first blocker is over. A second blocker, a second message that is only with
 * the client yet, and the second blocker again: the task is the owner's, on the ground of that second message alone.
 */
async function twoBlockers(s: Setup) {
  const c = await blocked(s);
  const first = (await s.writes(WORKER, "Take the key from the vault.")).id as string;
  becomes(s, first, "observed");
  await says(s, c.claim, SERVER);
  const second = (await s.writes(WORKER, "It is up again.")).id as string;
  await says(s, c.claim, SERVER);
  assert.deepEqual([stateOf(s, second), answers(s), count(s, "team_blockers_owners"), grounds(s)], ["queued", ["o stands", "o stands"], 1, [1]]);
  return { ...c, second };
}

test("a blocker that came back after an answer that arrived stays the owner's when another escalation falls with its own answer", () =>
  within(async (s) => {
    const { run, claim, second } = await twoBlockers(s);
    // The first blocker comes back, though its answer arrived. That is a reason of its own, recorded beside the other.
    await says(s, claim);
    assert.deepEqual([count(s, "team_blockers_owners"), grounds(s), listed(s, run)], [1, [1, 1], ["answered"]]);
    becomes(s, second, "failed");
    assert.deepEqual([answers(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")], [["o stands", "o failed"], 1, 1]);
    for (let i = 0; i < 3; i++) await s.tick();
    // It is still the owner's, whatever passes: its leader's answer doesn't count.
    await s.say(LEAD, WORKER);
    assert.deepEqual(
      [answers(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting"), listed(s, run)],
      [["o stands", "o failed"], 1, 1, ["answered"]],
    );
  }));

test("the other escalation fell first, and the blocker that then comes back after an answer that arrived is the owner's all the same", () =>
  within(async (s) => {
    const { run, claim, second } = await twoBlockers(s);
    becomes(s, second, "failed");
    assert.deepEqual([answers(s), count(s, "team_blockers_owners")], [["o stands", "o failed"], 0]);
    await says(s, claim);
    assert.deepEqual([count(s, "team_blockers_owners"), grounds(s), listed(s, run)], [1, [1, 1], ["answered"]]);
    await s.say(LEAD, WORKER);
    assert.deepEqual([answers(s), count(s, "team_blockers_waiting"), listed(s, run)], [["o stands", "o failed"], 1, ["answered"]]);
  }));

test("a report with no reason of its own records none while another escalation holds, and is its leader's when that one falls", () =>
  within(async (s) => {
    const { run, claim, second } = await twoBlockers(s);
    // A blocker nobody answered yet: it is the owner's only because the task's blockers are.
    await says(s, claim, "The disk is full.");
    assert.deepEqual([count(s, "team_blockers_owners"), grounds(s), listed(s, run)], [1, [1], ["answered"]]);
    becomes(s, second, "failed");
    assert.deepEqual([count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")], [0, 1]);
    await s.quiet();
    await s.say(LEAD, WORKER);
    assert.deepEqual([answers(s), count(s, "team_blockers_waiting")], [["o stands", "o failed", "m stands"], 0]);
  }));

test("the owner's message was uncertain for a while before its client refused it: it answered nothing, as one refused at once", () =>
  within(async (s) => {
    const { run, sent } = await comesBack(s);
    becomes(s, sent[0]!, "uncertain");
    assert.deepEqual([answers(s), count(s, "team_blockers_owners"), listed(s, run)], [["o stands"], 1, ["answered"]]);
    becomes(s, sent[0]!, "failed");
    assert.deepEqual([answers(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")], [["o failed"], 0, 1]);
    await s.quiet();
    await s.say(LEAD, WORKER);
    assert.deepEqual([answers(s), count(s, "team_blockers_waiting"), listed(s, run)], [["o failed", "m stands"], 0, [null]]);
  }));

test("an escalation that rests on how many blockers the leader was told of stays when an answer fails", () =>
  within(async (s) => {
    const { run, claim } = await blocked(s);
    await says(s, claim, "The test server is down.");
    await s.quiet();
    // A third one is the owner's, by the count: nothing it rests on can be taken back.
    await says(s, claim, "The disk is full.");
    assert.deepEqual([count(s, "team_blockers_owners"), grounds(s), listed(s, run)], [1, [null], ["answered"]]);
    // The owner's message answers it, and then never arrived: it is the owner's as before.
    const { id } = await s.writes(WORKER);
    assert.deepEqual([answers(s), count(s, "team_blockers_owners")], [["o stands"], 0]);
    becomes(s, id as string, "failed");
    assert.deepEqual([answers(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")], [["o failed"], 1, 1]);
    await s.tick();
    assert.deepEqual(listed(s, run), ["answered"]);
  }));

const DISK = "The disk is full.";
const escalations = (s: Setup) => count(s, "team_blockers_facts WHERE kind = 'escalated'");
/**
 * The leader was told of two blockers. The owner's message is with the worker's client, which begins the leader's
 * allowance anew while it stands. A third blocker is reported: the leader's to hear of, as things stand.
 */
async function third(s: Setup) {
  const c = await blocked(s);
  await says(s, c.claim, SERVER);
  await s.quiet();
  const message = (await s.writes(WORKER, "It is up again.")).id as string;
  await says(s, c.claim, DISK);
  await s.quiet();
  assert.deepEqual([stateOf(s, message), answers(s), escalations(s), count(s, "team_blockers_owners"), told(s)], ["queued", ["o stands"], 0, 0, 3]);
  return { ...c, message };
}

for (const never of ["failed", "expired", "denied"] as const)
  test(`the owner's message began the leader's allowance anew and then ${never}: the third blocker is the owner's, as if it had never been written`, () =>
    within(async (s) => {
      const { run, message } = await third(s);
      becomes(s, message, never);
      assert.deepEqual([answers(s), count(s, "team_blockers_owners"), grounds(s), count(s, "team_blockers_waiting")], [["o failed"], 1, [null], 1]);
      for (let i = 0; i < 3; i++) await s.tick();
      assert.deepEqual(listed(s, run), ["answered"]);
      await s.say(LEAD, WORKER);
      assert.deepEqual([answers(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting"), listed(s, run)], [["o failed"], 1, 1, ["answered"]]);
      // The owner's answer that arrives ends it, as it ends any other.
      becomes(s, (await s.writes(WORKER, "Clear the cache.")).id as string, "observed");
      assert.deepEqual([answers(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")], [["o failed", "o stands"], 0, 0]);
    }));

test("the leader answered the third blocker before the owner's message failed: that answer was let in by the message, and falls with it", () =>
  within(async (s) => {
    const { run, message } = await third(s);
    await s.say(LEAD, WORKER);
    assert.deepEqual([answers(s), count(s, "team_blockers_waiting")], [["o stands", "m stands"], 0]);
    becomes(s, message, "failed");
    assert.deepEqual([answers(s), count(s, "team_blockers_owners"), grounds(s), count(s, "team_blockers_waiting")], [["o failed", "m failed"], 1, [null], 1]);
    await s.tick();
    assert.deepEqual(listed(s, run), ["answered"]);
  }));

test("the owner answered the third blocker too, and that answer stands: the first one failing changes nothing", () =>
  within(async (s) => {
    const { message } = await third(s);
    await s.writes(WORKER, "Clear the cache.");
    becomes(s, message, "failed");
    assert.deepEqual([answers(s), escalations(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")], [["o failed", "o stands"], 0, 0, 0]);
  }));

test("the leader had been told of one blocker only: the owner's message failing makes the next one nobody's but its leader's", () =>
  within(async (s) => {
    const { claim } = await blocked(s);
    const message = (await s.writes(WORKER)).id as string;
    await says(s, claim, SERVER);
    await s.quiet();
    becomes(s, message, "failed");
    assert.deepEqual([answers(s), escalations(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")], [["o failed"], 0, 0, 1]);
    await s.say(LEAD, WORKER);
    assert.deepEqual([answers(s), count(s, "team_blockers_waiting")], [["o failed", "m stands"], 0]);
  }));

test("what an escalation rests on is never changed afterwards", () =>
  within(async (s) => {
    await comesBack(s);
    assert.throws(() => s.db.prepare("UPDATE team_blockers_facts SET ground = NULL WHERE kind = 'escalated'").run(), /never changes/);
    assert.deepEqual(grounds(s), [1]);
  }));

test("with Team switched off in between, a message that never arrived changes nothing of Team's", () =>
  within(async (s) => {
    const { sent } = await comesBack(s);
    s.workClaims.setSettings(s.project, { mode: "ask", team: "off" });
    await s.timers();
    const rows = () =>
      JSON.stringify(
        (s.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'team_%' ORDER BY name").all() as Array<{ name: string }>).map(
          ({ name }) => [name, s.db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all()],
        ),
      );
    const before = rows();
    becomes(s, sent[0]!, "failed");
    assert.equal(rows(), before);
    assert.deepEqual(answers(s), ["o stands"]);
  }));

// A leader's message is no answer to a blocker that is the owner's. While the owner's message is with the worker's
// client its answer stands, the blocker isn't the owner's, and the leader's message is let in as an answer. If the
// owner's message then never arrived, the blocker is the owner's again, and what was let in only because of that
// answer falls with it: the worker waits as before, nobody wakes it, and the owner is shown the blocker.
/** A blocker that is the owner's for good: the third one of its task, after its leader was told of two. */
async function owners(s: Setup) {
  const c = await blocked(s);
  await says(s, c.claim, "The test server is down.");
  await s.quiet();
  await says(s, c.claim, "The disk is full.");
  assert.deepEqual([count(s, "team_blockers_owners"), grounds(s), listed(s, c.run)], [1, [null], ["answered"]]);
  return c;
}
/** What is recorded, whose the blocker is, whether the worker waits, and what the owner's list says. */
const stands = (s: Setup, run: string) => [answers(s), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting"), listed(s, run)];
/** What a worker that goes on would move: the wake-ups to it, and the run's turns. */
const moved = (s: Setup, run: string) => [count(s, `team_wakes WHERE recipient = '${WORKER}'`), s.teamRuns.run(run)!.turnsUsed];
async function restarted(s: Setup) {
  await s.stop().catch(() => {});
  await s.restart();
  await s.timers();
}

test("the leader's message that came while the owner's was with the client: once the owner's never arrived it is no answer either, and the worker isn't woken, also after a restart", () =>
  within(async (s) => {
    const { run } = await owners(s);
    const { id } = await s.writes(WORKER);
    await s.say(LEAD, WORKER);
    assert.deepEqual(stands(s, run), [["o stands", "m stands"], 0, 0, [null]]);
    becomes(s, id as string, "failed");
    const now = [["o failed", "m failed"], 1, 1, ["answered"]];
    assert.deepEqual(stands(s, run), now);
    const was = moved(s, run);
    for (let i = 0; i < 4; i++) await s.tick();
    assert.deepEqual([stands(s, run), moved(s, run)], [now, was]);
    await restarted(s);
    for (let i = 0; i < 4; i++) await s.tick();
    assert.deepEqual([stands(s, run), moved(s, run)], [now, was]);
  }));

test("the owner's message never arrived, and then the leader's message comes: it is no answer to what is the owner's", () =>
  within(async (s) => {
    const { run } = await owners(s);
    const { id } = await s.writes(WORKER);
    becomes(s, id as string, "failed");
    await s.say(LEAD, WORKER);
    const now = [["o failed"], 1, 1, ["answered"]];
    assert.deepEqual(stands(s, run), now);
    const was = moved(s, run);
    for (let i = 0; i < 4; i++) await s.tick();
    assert.deepEqual([stands(s, run), moved(s, run)], [now, was]);
  }));

test("the owner's message stays: the leader's answer after it stands", () =>
  within(async (s) => {
    const { run } = await owners(s);
    const { id } = await s.writes(WORKER);
    await s.say(LEAD, WORKER);
    becomes(s, id as string, "observed");
    for (let i = 0; i < 4; i++) await s.tick();
    assert.deepEqual(stands(s, run), [["o stands", "m stands"], 0, 0, [null]]);
  }));

test("a blocker that wasn't the owner's: the leader's answer stays when the owner's message never arrived", () =>
  within(async (s) => {
    const { run } = await blocked(s);
    const { id } = await s.writes(WORKER);
    await s.say(LEAD, WORKER);
    becomes(s, id as string, "failed");
    assert.deepEqual(stands(s, run), [["o failed", "m stands"], 0, 0, [null]]);
  }));

test("two messages of the owner's before the leader's: its answer stays while one of them stands, and falls with the last", () =>
  within(async (s) => {
    const { run } = await owners(s);
    const first = (await s.writes(WORKER)).id as string;
    const second = (await s.writes(WORKER, "And this.")).id as string;
    await s.say(LEAD, WORKER);
    becomes(s, first, "failed");
    assert.deepEqual(stands(s, run), [["o failed", "o stands", "m stands"], 0, 0, [null]]);
    becomes(s, second, "expired");
    assert.deepEqual(stands(s, run), [["o failed", "o failed", "m failed"], 1, 1, ["answered"]]);
  }));
