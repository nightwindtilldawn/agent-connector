// A turn whose client goes on saying it is in it while nothing else shows any work (src/team-quiet-turns.ts;
// docs/team.md, "Unfinished work"), on the engine as it is composed. Its task is listed, for the owner and once for the
// leader, and nothing is done to the session.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TEAM_DEFAULTS } from "../src/api-types.ts";
import { engine, LEAD, REVIEWER, type Setup, task, TEAM_LEADER, WORKER } from "./team-engine.ts";

const QUIET = TEAM_DEFAULTS.quietTurnMs;
const MINUTE = 60_000;
const listed = (s: Setup, run: string) => s.workClaims.runTasks(run).map((t) => [t.listed?.reason ?? null, t.listed?.last ?? null]);
const TURN_QUIET = [["turn-quiet", "work-open"]];
const NOTHING = [[null, null]];

/** Time passes with the engine at work, as src/main.ts runs it, and each session's client goes on saying what it says. */
async function passes(s: Setup, ms: number) {
  for (let left = ms; left > 0; left -= 10 * MINUTE) {
    s.pass(Math.min(left, 10 * MINUTE));
    await s.timers();
  }
}
/** A worker in a turn on its task, which its client says it is in until the turn ends. */
async function inItsTurn(run: (s: Setup, at: { run: string; id: string; claim: string }) => Promise<void>) {
  const s = await engine({ quickLooks: true });
  try {
    const { run: id, ids } = await s.planned([task("one")]);
    await s.quiet();
    await s.begin(WORKER);
    const claim = await s.accept(ids.one!);
    await run(s, { run: id, id: ids.one!, claim });
  } finally {
    await s.close();
  }
}
/** What the leader was sent for, and what its tasks show it. */
const sent = (s: Setup) => s.causes("task-stalled").length;
const shown = async (s: Setup, session = LEAD) =>
  (await s.read(session)).tasks.flatMap((t: any) => (t.overseen?.needsAttention ?? []).map(({ id: _i, since: _s, ...x }: any) => x));
const ENTRY = { item: "work", reason: "turn-quiet", session: WORKER, next: "message-session" };
/** Each of the session's turns, its claim and what it was sent: nothing here may end or interrupt any of it. */
const untouched = (s: Setup) => [
  s.db.prepare("SELECT session, ended FROM turn_records WHERE session = ?").all(WORKER).length,
  s.db
    .prepare("SELECT state FROM work_claims")
    .all()
    .map((c) => c.state),
  s.dispatched.filter((d) => d.to === WORKER).length,
];

test("a turn that shows no sign of work for an hour has its task listed, for the owner and once for the leader, also over a restart", () =>
  inItsTurn(async (s, { run }) => {
    const before = untouched(s);
    await passes(s, QUIET - 5 * MINUTE);
    assert.deepEqual([listed(s, run), sent(s)], [NOTHING, 0]);
    await passes(s, 10 * MINUTE);
    assert.deepEqual([listed(s, run), sent(s)], [TURN_QUIET, 1]);
    await s.restart();
    await passes(s, 30 * MINUTE);
    assert.deepEqual([listed(s, run), sent(s)], [TURN_QUIET, 1]);
    assert.equal(s.dispatched.filter((d) => d.to === LEAD).length, 1);
    assert.deepEqual(await shown(s), [ENTRY]);
    assert.match((await s.read(LEAD)).attentionNote, / turn-quiet: /);
    assert.deepEqual(untouched(s), before);
  }));

for (const [what, does] of [
  ["its log gains a line", (s: Setup) => s.writesLog(WORKER)],
  ["it reads its tasks", (s: Setup) => s.read(WORKER)],
  ["it reports on its task", (s: Setup, claim: string) => s.call(WORKER, "report_progress", { claim, note: "Still at it." })],
] as const)
  test(`the listing ends once ${what}, and the same turn is the leader's news no second time`, () =>
    inItsTurn(async (s, { run, claim }) => {
      await passes(s, QUIET + 10 * MINUTE);
      assert.deepEqual(listed(s, run), TURN_QUIET);
      await does(s, claim);
      await s.readLogs();
      assert.deepEqual([listed(s, run), await shown(s)], [NOTHING, []]);
      await passes(s, QUIET - 10 * MINUTE);
      assert.deepEqual(listed(s, run), NOTHING);
      await passes(s, 20 * MINUTE);
      assert.deepEqual([listed(s, run), sent(s)], [TURN_QUIET, 1]);
      // And once the turn ends, whatever it left is asked for as after any turn.
      await s.end(WORKER);
      assert.deepEqual(listed(s, run), NOTHING);
      const ran = await s.play({});
      assert.ok(ran.includes(WORKER), ran.join());
    }));

test("a turn whose session waits for something it started isn't quiet until as long after that was due", () =>
  inItsTurn(async (s, { run, claim }) => {
    await s.call(WORKER, "report_progress", { claim, progress: "in_progress", waitingOn: { kind: "tests", minutes: 2 * (QUIET / MINUTE) } });
    await passes(s, 3 * QUIET - 10 * MINUTE);
    assert.deepEqual(listed(s, run), NOTHING);
    await passes(s, 20 * MINUTE);
    assert.deepEqual(listed(s, run), TURN_QUIET);
  }));

test("a turn that nothing shows its session to be in is over, as before: its task is asked for again", () =>
  inItsTurn(async (s, { run }) => {
    s.leaves(WORKER);
    await passes(s, QUIET + 10 * MINUTE);
    assert.equal(s.causes("work-open").length, 1);
    assert.ok(!listed(s, run).flat().includes("turn-quiet"));
  }));

test("a session that owes the run nothing isn't looked at, a reviewer's turn is, and the leader isn't told of its own", () =>
  inItsTurn(async (s, { run, id, claim }) => {
    await s.complete(id, claim);
    // The worker handed its work in: what it does now is no part of the run.
    await s.begin(REVIEWER);
    await s.read(REVIEWER);
    await passes(s, QUIET + 10 * MINUTE);
    assert.deepEqual([listed(s, run), sent(s)], [[["turn-quiet", "review-ready"]], 1]);
    assert.deepEqual(await shown(s), [{ ...ENTRY, item: "review", session: REVIEWER }]);
    // The reviewer leads the run by now: its own turn is the owner's to see.
    s.teamRuns.setLeader(run, (await s.workClaims.designate(s.project, REVIEWER, TEAM_LEADER)).designation);
    await s.timers();
    assert.deepEqual(listed(s, run), [["turn-quiet", "review-ready"]]);
    assert.equal(s.dispatched.filter((d) => d.to === REVIEWER).length, 0);
  }));
