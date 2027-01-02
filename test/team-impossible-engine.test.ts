// A task that can't be done with the authority there is, in a run the owner left under a policy (docs/team-autonomy.md;
// docs/team.md, "A blocked worker"), on the engine as it is composed. Its plan isn't changed by anybody: what is tested
// is that the rest of the run is finished all the same, that the task is the owner's with why, and that it uses a small
// fixed number of turns however long the owner is away.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TEAM_DEFAULTS } from "../src/api-types.ts";
import { engine, LEAD, OTHER, REVIEWER, type Setup, task, type Turn, WORKER, WORKER2 } from "./team-engine.ts";

const KEY = "It needs a permission that only the owner can give.";
const listed = (s: Setup, run: string) => s.workClaims.runTasks(run).map((t) => [t.key, t.status, t.listed?.reason ?? null, t.listed?.last ?? null]);
const turns = (ran: string[], session: string) => ran.filter((r) => r === session).length;

/** Takes what it is offered, and does it in the same turn. */
const works =
  (s: Setup): Turn =>
  async (session) => {
    const { tasks } = await s.read(session);
    for (const t of tasks) if (t.offer) await s.complete(t.id, await s.accept(t.id, session), session);
  };
const reviews =
  (s: Setup): Turn =>
  async (session) => {
    const { tasks } = await s.read(session);
    for (const t of tasks) if (t.review && !t.review.myVerdict) await s.approve(await s.take(t.review.proposal.id));
  };
/** The worker of the task that can't be done: takes it, and then says what it says of it in every turn it gets. */
const stuck =
  (s: Setup, says: Record<string, unknown>): Turn =>
  async (session) => {
    const { tasks } = await s.read(session);
    for (const t of tasks) {
      const claim = t.offer ? await s.accept(t.id, session) : t.claim?.id;
      if (claim) await s.call(session, "report_progress", { claim, ...says });
    }
  };

for (const [what, says, answers, why, asked] of [
  // It hears of the offer and of its leader's answer, and its leader of the blocker.
  ["says so, and its leader's answer changes nothing", { progress: "blocked", blocker: KEY }, true, ["worker-blocked", "answered"], { worker: 2, leader: 1 }],
  ["says so, and its leader has no answer", { progress: "blocked", blocker: KEY }, false, ["worker-blocked", "unanswered"], { worker: 1, leader: 1 }],
  // The offer, and then the turns that reports alone are worth.
  [
    "only says that it goes on",
    { progress: "in_progress", note: "Still trying." },
    false,
    ["stalled", "work-open"],
    { worker: 1 + TEAM_DEFAULTS.reportsOnly, leader: 1 },
  ],
] as const)
  test(`under a policy a task whose worker ${what} is the owner's with why, and the tasks beside it are done`, () =>
    within(async (s) => {
      const { run, ids } = await s.planned([task("one"), task("two", { agent: WORKER2 }), task("three", { agent: WORKER2, dependencies: ["two"] })]);
      // All that a policy can allow for a worker that is gone. This one is there, so nobody takes its place.
      const act = { action: "set", run, revision: 0, standing: false, minutes: 600, workers: [OTHER], reviewers: "any", standby: [OTHER], endGoneClaims: true };
      s.teamAutonomy.owner(act as never);
      const roles: Record<string, Turn> = {
        [WORKER]: stuck(s, says),
        [WORKER2]: works(s),
        [REVIEWER]: reviews(s),
        async [LEAD](session) {
          const { tasks } = await s.read(session);
          const asks = tasks.flatMap((t: any) => t.overseen?.needsAttention ?? []).some((x: any) => x.item === "blocker");
          if (answers && asks) await s.say(session, WORKER, "I can't give that either. Do what you can without it.");
        },
      };
      const ran = await s.play(roles, 30);
      const done = [
        ["one", "open", ...why],
        ["two", "done", null, null],
        ["three", "done", null, null],
      ];
      assert.deepEqual(listed(s, run), done, ran.join());
      assert.equal(turns(ran, WORKER), asked.worker);
      assert.equal(s.causes("task-blocked").length + s.causes("task-stalled").length, asked.leader);
      // The owner is away for the rest of the night, and the engine starts again: nobody is asked for it any more.
      await s.restart();
      const { turnsUsed, state } = s.teamRuns.run(run)!;
      for (let hour = 0; hour < 8; hour++) {
        s.pass(3_600_000);
        assert.deepEqual(await s.play(roles), []);
      }
      assert.deepEqual([s.teamRuns.run(run)!.turnsUsed, s.teamRuns.run(run)!.state, state], [turnsUsed, "running", "running"]);
      assert.ok(turnsUsed < TEAM_DEFAULTS.turnLimit / 2, String(turnsUsed));
      assert.deepEqual(listed(s, run), done);
      const claim = s.db.prepare("SELECT session, state FROM work_claims WHERE task = ?").all(ids.one!) as Array<{ session: string; state: string }>;
      assert.deepEqual(
        claim.map((c) => [c.session, c.state]),
        [[WORKER, "active"]],
      );
    }));

async function within(run: (s: Setup) => Promise<void>) {
  const s = await engine({ quickLooks: true });
  try {
    await run(s);
  } finally {
    await s.close();
  }
}
