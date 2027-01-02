// One of the owner's 36 scenarios (test/team/scenarios.ts), on a real engine and its own routes: a permission is taken
// back while the session that has it is at work (26). The owner does it on the page, as they would.
import "./homes.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { once, SECOND } from "./checks.ts";
import { type Harness, rehearse, ROUTED, STEADY } from "./harness.ts";
import { measured } from "./scenarios-evidence.ts";
import { reviewer, worker, workFile } from "./scripts.ts";
import { night } from "./streams.ts";
import { finish, goalToPlan, setUpTeam, shown, type Team } from "./team.ts";

const revoke = (h: Harness, session: string) => h.owner.act("revoke-access", "POST", "/api/v1/messaging/access", { action: "revoke", session });
const restore = (h: Harness, session: string) => h.owner.act("restore-access", "POST", "/api/v1/messaging/access", { action: "restore", session });
const ended = (h: Harness, team: Team) => async () => (await shown(h, team)).run.state === "ended";
const rows = (h: Harness, sql: string, ...args: string[]) =>
  h.parts.db
    .prepare(sql)
    .all(...args)
    .map((r) => ({ ...r }));
/** How many messages the engine and the agents sent a session so far. */
const sentTo = (h: Harness, session: string) =>
  rows(h, "SELECT id FROM agent_messages WHERE to_agent || ':' || to_session = ? AND state NOT IN ('denied', 'failed', 'expired')", session).length;

test("Scenario 26: the holder's access is revoked in the middle of its turn: its claim ends at once, what it does after that is refused, nobody asks it again, and another worker the owner names does the task", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { worker: { sloppyFirst: [] } });
    const spare = h.agents.open(ROUTED.id, SECOND, { workspace: h.project, title: "Spare worker", script: worker() });
    await h.tick();
    const { card } = await goalToPlan(h, team);
    const claims = () => rows(h, "SELECT session, state, reason FROM work_claims WHERE task = ? ORDER BY acquired_at", card.taskIds.a);
    let atOnce: unknown[] = [];
    // It holds task a, has said it began and has written its file. Its next call would propose the completion.
    const revoked = once(h, { session: team.worker, turn: 1, made: 3, tool: "report_progress" }, async () => {
      await revoke(h, team.worker);
      atOnce = claims();
    });
    await h.owner.approvePlan(card.plan);
    await h.settle({ idleAdvances: 0 });
    assert.equal(revoked(), true);
    assert.deepEqual(atOnce, [{ session: team.worker, state: "revoked", reason: "access-revoked" }], "in the revocation's own transaction");
    const last = h.agents.trace
      .filter((t) => t.session === team.worker)
      .at(-1)!
      .calls.at(-1)!;
    assert.match(`${last.tool} ${last.outcome}`, /^report_progress (refused|not-applied)/, last.outcome);
    assert.deepEqual(rows(h, "SELECT id FROM work_proposals WHERE task = ?", card.taskIds.a), [], "its proposal isn't recorded");

    // For an hour nothing is sent to it, and the run says what it waits for.
    const had = sentTo(h, team.worker);
    await night(h, 60);
    assert.equal(sentTo(h, team.worker), had);
    const a = (await shown(h, team)).work("a");
    assert.deepEqual([a.status, a.claim?.state, a.listed?.reason], ["open", "revoked", "claim-revoked"], "the owner is shown the task, and why");
    const waits = { listed: a.listed?.reason, last: a.listed?.last, can: a.can };
    assert.ok(existsSync(join(h.project, workFile(card.taskIds.a))), "its file is left as it was");

    // The owner names somebody else for what it was to do. Given its access back, it takes nothing of it up again.
    for (const key of ["a", "b", "c"]) await h.owner.setAgent(card.taskIds[key], spare);
    await restore(h, team.worker);
    await night(h, 120, ended(h, team));
    const done = await finish(h, team.project);
    assert.deepEqual([done.run?.state, done.run?.reason], ["ended", "completed"]);
    assert.deepEqual(
      claims().map((c) => [c.session, c.state]),
      [
        [team.worker, "revoked"],
        [spare, "completed"],
      ],
    );
    assert.equal(h.agents.trace.filter((t) => t.session === team.worker).length, 1, "it had no other turn");
    measured("Task a while nobody had it", waits);
  }));

test("Scenario 26: the named reviewer's access is revoked between taking a review and its verdict: the verdict is refused, the review ends, nothing completes, and the reviewer the owner names next decides", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { worker: { sloppyFirst: [] } });
    const next = h.agents.open(STEADY.id, SECOND, { workspace: h.project, title: "Next reviewer", script: reviewer() });
    await h.tick();
    h.owner.phase = "setup";
    await h.owner.designate(team.project, next, "reviewer");
    h.owner.phase = "run";
    const { card } = await goalToPlan(h, team);
    const reviews = () => rows(h, "SELECT session, state, reason FROM work_reviews WHERE task = ? ORDER BY taken_at", card.taskIds.a);
    const revoked = once(h, { session: team.reviewer, turn: 1, made: 2, tool: "review_task" }, () => revoke(h, team.reviewer).then(() => {}));
    await h.owner.approvePlan(card.plan);
    await h.settle({ idleAdvances: 2 });
    assert.equal(revoked(), true);
    assert.deepEqual(reviews(), [{ session: team.reviewer, state: "ended", reason: "revoked" }], "no verdict of it is recorded");
    const a = (await shown(h, team)).work("a");
    assert.deepEqual([a.status, a.listed?.reason, a.listed?.last], ["open", "reviewer-cannot-review", "access-revoked"]);
    const had = sentTo(h, team.reviewer);
    await night(h, 30);
    assert.equal(sentTo(h, team.reviewer), had, "nobody asks it again");

    for (const key of ["a", "b", "c"])
      await h.owner.act("set-reviewer", "POST", "/api/v1/working-state/runs", { action: "set-reviewer", task: card.taskIds[key], reviewer: next });
    await night(h, 120, ended(h, team));
    const done = await finish(h, team.project);
    assert.deepEqual([done.run?.state, done.run?.reason], ["ended", "completed"]);
    assert.deepEqual(
      done.completions.map((c) => c.counting),
      [0, 1, 2].map(() => [{ session: next, verdict: "approved" }]),
    );
    measured("Task a while its reviewer had no access", { listed: a.listed?.reason, last: a.listed?.last, can: a.can });
  }));
