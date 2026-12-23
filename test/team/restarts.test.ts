// Team, milestone M8 (docs/adr/0007-team-coordination-loop.md): a restart loses nothing. The main rehearsal, with the
// engine stopped and started again at random points: before and after every turn and every pass, sometimes twice in a
// row, and inside the hand-over of a wake-up. However that falls, the owner acts twice. In the second half it is
// stopped inside turns too. The engine can't measure such a turn, so exactly the task its worker had may also need the
// owner, and nothing else may.
//
// The seeds are fixed: a failure names its seed and tells where the engine was stopped. AC_RESTART_SEEDS=1,2,3 runs
// others in their place, for a longer look.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Harness, rehearse } from "./harness.ts";
import { finish, GOAL, problems, setUpTeam, shown } from "./team.ts";

/** Repeatable random numbers (mulberry32). */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** How likely a stop is between two steps, inside a hand-over, and before each call of a turn. */
const BETWEEN = 0.4;
const IN_SEND = 0.15;
const IN_TURN = 0.08;

interface Restless {
  /** The tasks whose worker had a turn cut off. */
  cut: Set<string>;
  /** The tasks the owner had to confirm. */
  confirmed: string[];
}

/** The run under those restarts. `story` is told where the engine was stopped, in order. */
async function restless(h: Harness, seed: number, insideTurns: boolean, story: string[]): Promise<Restless> {
  const next = random(seed);
  const [cut, confirmed]: [Set<string>, string[]] = [new Set(), []];
  const team = await setUpTeam(h);
  const role = (session: string) => (session === team.leader ? "leader" : session === team.worker ? "worker" : "reviewer");
  const restart = async (where: string) => {
    const twice = next() < 0.25;
    story.push(twice ? `${where}, twice` : where);
    for (let i = 0; i < (twice ? 2 : 1); i++) {
      await h.stop();
      await h.start();
    }
  };
  const perhaps = async (where: string) => {
    if (next() < BETWEEN) await restart(where);
  };

  h.agents.faults.onDispatch = async (session) => {
    if (next() < IN_SEND) {
      story.push(`as the ${role(session)}'s wake-up was handed over`);
      await h.stop();
    }
    return "take" as const;
  };
  // Away for the rest of a turn at most once for each role: what a session leaves undone twice in a row is stalled,
  // and that is the owner's by the record.
  const away = new Set<string>();
  const inTurn = async (session: string, where: string) => {
    if (!insideTurns || !h.running || next() >= IN_TURN) return;
    if (session === team.worker) cut.add((await shown(h, team)).run.work.find((w) => !w.completed)!.key);
    if (next() < 0.4 && !away.has(session)) {
      away.add(session);
      story.push(`${where}, until the turn was over`);
      await h.stop();
    } else await restart(where);
  };
  h.agents.faults.onStart = ({ session, turn }) => inTurn(session, `as the ${role(session)}'s turn ${turn} began`);
  h.agents.faults.beforeCall = ({ session, turn, tool }) => inTurn(session, `in the ${role(session)}'s turn ${turn}, before ${tool}`);

  /** Steps until nothing is left to do, as Harness.settle does, with a chance of a restart between any two. */
  const goOn = async () => {
    for (let idle = 0; idle < 7; ) {
      await perhaps("before a turn could begin");
      const ran = await h.agents.run({ turns: 1 });
      if (!h.running) await h.start();
      await perhaps(ran ? "after a turn" : "with nobody in a turn");
      await h.tick();
      if (!h.running) await h.start();
      if (ran || h.agents.queued().length) idle = 0;
      else {
        idle++;
        h.advance(61_000);
      }
    }
  };

  const run = await h.owner.startRun(team.project, GOAL, team.leads);
  await goOn();
  const { card } = await h.owner.plans(run.id);
  assert.ok(card, "the leader's plan waits for the owner");
  await h.owner.approvePlan(card.plan);
  await goOn();
  for (;;) {
    const { run } = await shown(h, team);
    if (run.state === "ended") break;
    // Only what a cut-off turn left unmeasured may wait for the owner, and only in the task that turn was for.
    const waiting = run.work.filter((w) => !w.completed && w.phase !== "waiting");
    assert.deepEqual(
      waiting.map((w) => [w.key, w.needsOwner, [...new Set(w.found.map((f) => `${f.reason} ${f.session === team.worker}`))], w.proposal?.state]),
      waiting.map((w) => [w.key, ["unassessed"], ["unassessed true"], "pending"]),
    );
    assert.equal(waiting.length, 1);
    const [{ key, found, proposal }] = waiting;
    assert.ok(cut.has(key), `task ${key} needs the owner (${found.map((f) => f.why).join(", ")}) and no turn of its worker was cut off`);
    assert.ok(!confirmed.includes(key));
    await h.owner.confirm(proposal!.id);
    confirmed.push(key);
    await goOn();
  }
  const end = await finish(h, team.project);
  assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", ...confirmed.map(() => "confirm-completion")]);
  if (!confirmed.length) assert.deepEqual(problems(end), []);
  assert.deepEqual([end.run?.state, end.run?.reason, end.completions.length], ["ended", "completed", 3]);
  // Nobody gave a verdict twice. Task b was sent back once, unless a turn cut off had already written its sloppy file:
  // the worker's next turn then finishes that file before anybody reviews it.
  const verdicts = h.parts.db
    .prepare("SELECT substr(task, -1) || ':' || state AS v FROM work_reviews WHERE verdict_at IS NOT NULL ORDER BY verdict_at")
    .all()
    .map((r) => r.v);
  const sentBack = verdicts.includes("b:changes-requested") || !cut.has("b") ? ["b:changes-requested"] : [];
  assert.deepEqual(verdicts, ["a:approved", ...sentBack, "b:approved", "c:approved"]);
  return { cut, confirmed };
}

/** What the seeds marked todo wait for: the same fix as the restarts in rehearsal.test.ts. */
const LOOK_LOST = "waits for M5: the latest look at each folder kept in the ledger, so a restart before a woken turn costs the owner nothing";

const others = process.env.AC_RESTART_SEEDS?.split(",").map(Number);
for (const { name, insideTurns, seeds, waiting } of [
  { name: "between any two steps", insideTurns: false, seeds: [1, 2, 3, 4], waiting: [1, 2, 4] },
  { name: "between any two steps and inside turns", insideTurns: true, seeds: [4, 11, 12, 13], waiting: [11] },
])
  for (const seed of others ?? seeds)
    test(
      `Team rehearsal: the engine restarts ${name}, and the run ends as it would have (seed ${seed})`,
      {
        todo: !others && waiting.includes(seed) ? LOOK_LOST : false,
      },
      (t) =>
        rehearse(async (h) => {
          const story: string[] = [];
          const { cut, confirmed } = await restless(h, seed, insideTurns, story).catch((error: unknown) => {
            t.diagnostic(`seed ${seed}, the engine was stopped: ${story.join("; ")}`);
            throw error;
          });
          assert.ok(story.length > 5, `${story.length} restarts`);
          t.diagnostic(`${story.length} stops; turns cut off in ${[...cut].join(", ") || "no task"}; the owner confirmed ${confirmed.join(", ") || "none"}`);
        }),
    );
