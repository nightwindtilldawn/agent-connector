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

// The owner's reply is recorded before it is handed over. Until its delivery says what became of it, anything can come
// in between. Whatever does: one that wasn't taken, or was refused later, never counts, and once the Team rules no
// longer hold for the task nothing of Team's is written for it.
const teamRows = (s: Setup) =>
  JSON.stringify(
    (s.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'team_%' ORDER BY name").all() as Array<{ name: string }>).map(
      ({ name }) => [name, s.db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all()],
    ),
  );
type Blocked = Awaited<ReturnType<typeof blocked>> & { task: string };
/** `ends`: the Team rules no longer hold for the task after it, and the engine's own closing pass has run. */
const BETWEEN: Array<[string, (s: Setup, c: Blocked) => unknown, { ends?: boolean }?]> = [
  ["nothing", () => undefined],
  ["a housekeeping pass", (s) => s.tick()],
  ["a board read", (s) => s.workClaims.board(true)],
  ["a pass and an hour", (s) => s.timers().then(() => s.pass(60 * 60_000))],
  ["the blocker reported again", (s, c) => s.ask(WORKER, "report_progress", { claim: c.claim, progress: "blocked", blocker: "The door is shut." })],
  ["work reported", (s, c) => s.ask(WORKER, "report_progress", { claim: c.claim, progress: "working" })],
  ["the task proposed as done", (s, c) => s.complete(c.task, c.claim, WORKER)],
  [
    "the task edited",
    (s, c) => {
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.workingState.task(c.task)!;
      s.workingState.update({ ...input, objective: "Do it another way." }, revision);
    },
  ],
  ["a second reply", (s) => s.say("owner", WORKER)],
  ["the leader's answer", (s) => s.say(LEAD, WORKER)],
  ["Team switched off", (s) => s.workClaims.setSettings(s.project, { mode: "ask", team: "off" }), { ends: true }],
  ["the run stopped", (s, c) => s.teamRuns.stop(c.run), { ends: true }],
];
for (const outcome of ["taken", "not taken", "refused later"] as const)
  for (const [what, between, { ends = false } = {}] of BETWEEN)
    test(`the owner's reply on its way, ${what} in between, then ${outcome}`, () =>
      within(async (s) => {
        const c = await blocked(s);
        const task = (s.db.prepare("SELECT task FROM team_blockers WHERE state = 'current'").get() as { task: string }).task;
        let answer!: (took: "taken" | "closed") => void;
        const reached = new Promise<void>((there) => {
          s.during.reply = () => {
            s.during.reply = undefined;
            there();
            return new Promise((resolve) => (answer = resolve));
          };
        });
        const sent = s.integrations.get("test")!.replies!.send("worker", "Go on.");
        await reached;
        const fact = () => s.db.prepare("SELECT state, follow FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id LIMIT 1").get();
        assert.deepEqual({ ...fact() }, { state: "stands", follow: 1 });

        await between(s, { ...c, task });
        if (ends) await s.timers();
        await s.workClaims.teamSettled();
        const ruled = Boolean(s.db.prepare("SELECT 1 FROM team_ruled_tasks WHERE task = ?").get(task));
        assert.equal(ruled, !ends);
        const before = teamRows(s);

        answer(outcome === "not taken" ? "closed" : "taken");
        const reply = await sent;
        if ("id" in reply) s.replied.set(reply.id, outcome === "taken" ? "taken" : "refused");
        s.workClaims.sweep();
        await s.workClaims.teamSettled();
        // One its channel says was taken stands, and is asked about while the channel still knows of it.
        if (ruled) assert.deepEqual({ ...fact() }, outcome === "taken" ? { state: "stands", follow: 1 } : { state: "failed", follow: 0 });
        else assert.equal(teamRows(s), before, "left as recorded");
      }));

test("the owner's reply on its way when the engine stopped: nobody can tell, so it stands", () =>
  within(async (s) => {
    await blocked(s);
    s.during.reply = () => new Promise(() => {});
    void s.integrations.get("test")!.replies!.send("worker", "Go on.");
    for (let i = 0; i < 100; i++) await Promise.resolve();
    await restarted(s);
    s.workClaims.sweep();
    assert.deepEqual(answers(s), ["o stands reply"]);
    assert.equal(s.db.prepare("SELECT count(*) AS n FROM team_blockers_facts WHERE follow = 1").get()!.n, 0);
  }));
