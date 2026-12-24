// The owner's answer to a blocker counts when its delivery is known, however that becomes known (docs/adr/0007, "A
// blocked worker waits for somebody else"). The engine can stop after a session's client has the answer and before
// anything records that. The next engine learns from the client that it arrived, and the answer counts then, once.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { engine, LEAD, type Setup, task, WORKER } from "./team-engine.ts";

async function within(run: (s: Setup) => Promise<void>) {
  const s = await engine();
  try {
    await run(s);
  } finally {
    await s.close();
  }
}
/** A worker that reported its task blocked, and a leader that was told and ended its turn without an answer. */
async function blocked(s: Setup) {
  const { run, ids } = await s.planned([task("one")]);
  await s.quiet();
  const claim = await s.accept(ids.one!, WORKER);
  await s.turn(WORKER, (session) => s.call(session, "report_progress", { claim, progress: "blocked", blocker: "There is no key." }));
  await s.quiet();
  return { run, claim };
}
const answers = (s: Setup) =>
  (
    s.db.prepare("SELECT how, state, ref FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id").all() as Array<{
      how: string;
      state: string;
      ref: string;
    }>
  ).map((f) => `${f.how} ${f.state} ${f.ref.split(":")[0]}`);
/** The engine ends right after the next handoff: the client has what was sent, and nothing after that is written. */
function stopsAfterHandoff(s: Setup) {
  s.during.handoff = () => {
    s.during.handoff = undefined;
    queueMicrotask(() => s.db.close());
  };
}
async function restarted(s: Setup) {
  await s.stop().catch(() => {});
  await s.restart();
  await s.timers();
}

/** The owner's message, of which nobody could tell whether it arrived. The owner sends it again. */
async function sendsAgain(s: Setup) {
  const before = s.during.handoff;
  s.during.handoff = undefined;
  s.answers.set(WORKER, "uncertain");
  const { id } = await s.writes(WORKER);
  s.answers.delete(WORKER);
  s.during.handoff = before;
  await s.messenger.sendAgain(id!, "again-1");
}
for (const [who, send, how] of [
  ["the owner's message", (s: Setup) => s.writes(WORKER), ["o stands message"]],
  ["the owner's reply from the app", (s: Setup) => s.say("owner", WORKER), ["o stands reply"]],
  ["the owner's message, sent again,", sendsAgain, ["o stands message", "o stands message"]],
  ["the leader's message", (s: Setup) => s.say(LEAD, WORKER), ["m stands message"]],
] as const)
  test(`${who} that arrived right before the engine stopped answers the blocker after the restart, once`, () =>
    within(async (s) => {
      const { run } = await blocked(s);
      stopsAfterHandoff(s);
      await send(s).catch(() => {});
      assert.equal(s.waiting.filter((w) => w.to === WORKER).length, how.length, "its client has it");
      await restarted(s);
      assert.deepEqual(answers(s), how);
      // Nothing counts it a second time: another pass, the client taking it, another restart.
      await s.turn(WORKER, s.read);
      await restarted(s);
      assert.deepEqual(answers(s), how);
      assert.equal(s.db.prepare("SELECT count(*) AS n FROM team_blockers_facts WHERE follow = 1").get()!.n, 0);
      assert.notEqual(s.workClaims.runTasks(run)[0]!.listed?.reason, "worker-blocked");
    }));

test("the owner's reply that its channel didn't take, or refused later, answers nothing", () =>
  within(async (s) => {
    await blocked(s);
    await s.end(WORKER, "gone");
    await s.integrations.get("test")!.replies!.send("worker", "Go on.");
    assert.deepEqual(answers(s), ["o failed reply"]);
    s.reopen(WORKER);
    const { id } = await s.say("owner", WORKER);
    assert.deepEqual(answers(s), ["o failed reply", "o stands reply"]);
    s.replied.set(id, "refused");
    await s.timers();
    assert.deepEqual(answers(s), ["o failed reply", "o failed reply"]);
  }));

test("the owner's message that never arrived answers nothing, and takes only itself away", () =>
  within(async (s) => {
    await blocked(s);
    await s.writes(WORKER);
    s.answers.set(WORKER, "uncertain");
    await s.writes(WORKER, "And this.");
    assert.deepEqual(answers(s), ["o stands message", "o stands message"]);
    const last = s.db.prepare("SELECT id FROM agent_messages ORDER BY rowid DESC LIMIT 1").get() as { id: string };
    s.db.prepare("UPDATE agent_messages SET state = 'failed' WHERE id = ?").run(last.id);
    assert.deepEqual(answers(s), ["o stands message", "o failed message"]);
  }));
