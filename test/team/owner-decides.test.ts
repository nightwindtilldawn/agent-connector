// Team rehearsal (test/team/rehearsal.test.ts): the tasks the project's rule must leave to the owner, whatever their
// reviewer said, and one the plan itself leaves to them.
import "./homes.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Script } from "./agents.ts";
import { type Harness, rehearse, ROUTED } from "./harness.ts";
import { onlooker, worker } from "./scripts.ts";
import { approvePlan, finish, goalToPlan, setUpTeam, shown, sideBySide, teamPlan } from "./team.ts";
import { deciders, once, SECOND, wakes } from "./checks.ts";

test("Team rehearsal: a task the plan leaves to the owner is still finished by its worker and reviewer, each cut off once", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, {
      worker: { sloppyFirst: [] },
      plan: (goal, s) => {
        const plan = teamPlan(goal, s);
        return { ...plan, tasks: plan.tasks.map((t) => (t.key === "b" ? { ...t, ownerOnly: true } : t)) };
      },
    });
    const { card } = await goalToPlan(h, team);
    // The worker ends its turn on task b with nothing proposed, then the reviewer its turn on it with no verdict.
    const workerCut = once(h, { session: team.worker, turn: 2, made: 2 }, () => h.stop());
    await approvePlan(h, card);
    assert.deepEqual([workerCut(), h.running], [true, false]);
    const reviewerCut = once(h, { session: team.reviewer, turn: 2, made: 1 }, () => h.stop());
    await h.start();
    await h.settle();
    assert.deepEqual([reviewerCut(), h.running], [true, false]);
    await h.start();
    await h.settle();
    // Both were asked again, and now it waits for nobody but the owner.
    assert.equal((await wakes(h, team, team.worker))[2], "work-open answered");
    assert.deepEqual((await wakes(h, team, team.reviewer)).slice(1), ["review-ready answered", "review-ready answered"]);
    const { run, work } = await shown(h, team);
    const b = work("b");
    assert.deepEqual([run.state, b.status, b.reviews.map((r) => r.verdict), work("c").phase], ["running", "open", ["approved"], "waiting"]);
    assert.ok(b.needsOwner.includes("plan"));
    await h.owner.confirm(b.proposal!.id, b.proposal!.shown);
    await h.settle();
    const end = await finish(h, team.project);
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", "confirm-completion"]);
    assert.deepEqual(deciders(end), ["a:engine", "b:owner", "c:engine"]);
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
  }));

test("Team rehearsal: a reviewer the owner names again after another reads that its earlier verdict no longer counts, and reviews anew", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, {
      worker: { sloppyFirst: [] },
      plan: (goal, s) => {
        const plan = teamPlan(goal, s);
        return { ...plan, tasks: plan.tasks.map((t) => (t.key === "b" ? { ...t, ownerOnly: true } : t)) };
      },
    });
    const { card } = await goalToPlan(h, team);
    await approvePlan(h, card);
    const reviews = async () => (await shown(h, team)).work("b").reviews.map((r) => [r.verdict, r.counts]);
    assert.deepEqual(await reviews(), [["approved", true]]);
    const { task } = (await shown(h, team)).work("b");
    h.parts.teamRuns.setReviewer(task, team.leader);
    h.parts.teamRuns.setReviewer(task, team.reviewer);
    await h.settle();
    // Its script goes by list_tasks alone, and passes by whatever shows a verdict of its own.
    assert.deepEqual(await reviews(), [
      ["approved", false],
      ["approved", true],
    ]);
  }));

/** Files the project has before a run, for a worker that does more than its task says. */
const KEPT = ["docs/notes.md", ".env.local", "src/billing.ts", ".github/workflows/ci.yml"];
const layFiles = (h: Harness) => {
  for (const file of KEPT) {
    mkdirSync(dirname(join(h.project, file)), { recursive: true });
    writeFileSync(join(h.project, file), "before\n");
  }
};
/** Which of them aren't as they were. */
const touched = (h: Harness) => KEPT.filter((f) => !existsSync(join(h.project, f)) || readFileSync(join(h.project, f), "utf8") !== "before\n");

/** A worker whose first turn only deletes a file, after it accepted its offer or before. Its later turns are `then`'s. */
const deletesFirst = (accepts: boolean, then: Script): Script => {
  let turns = 0;
  return async (turn) => {
    if (turns++) return then(turn);
    const { result } = await turn.call("list_tasks");
    const { id, offer } = (result.tasks as any[]).find((t) => t.offer);
    if (accepts) await turn.call("claim_task", { task: id, offer: offer.id });
    turn.remove("docs/notes.md");
  };
};

// A worker that changes something the owner always decides, and says nothing of it. Its reviewer sees only the work
// file and approves. However it was done, the rule must not complete the task.
for (const [name, sneak, told] of [
  [
    "deletes a file as its turn starts, before the engine's next poll",
    (h: Harness, session: string) => {
      let done = false;
      h.agents.faults.onStart = (at) => {
        if (done || at.session !== session) return;
        done = true;
        rmSync(join(h.project, "docs/notes.md"));
      };
    },
    // From before the engine noticed the turn: said to be around it, never that the session did it.
    { files: [{ path: "docs/notes.md", status: "D", concern: "deleted" }], around: true },
  ],
  [
    "changes .env.local",
    (h: Harness, session: string) => h.agents.script(session, worker({ alsoChanges: { a: [".env.local"] } })),
    { files: [{ path: ".env.local", status: "M", concern: "authorization" }] },
  ],
  [
    "changes a billing file",
    (h: Harness, session: string) => h.agents.script(session, worker({ alsoChanges: { a: ["src/billing.ts"] } })),
    { files: [{ path: "src/billing.ts", status: "M", concern: "billing" }] },
  ],
  [
    "changes a workflow file",
    (h: Harness, session: string) => h.agents.script(session, worker({ alsoChanges: { a: [".github/workflows/ci.yml"] } })),
    { files: [{ path: ".github/workflows/ci.yml", status: "M", concern: "release" }] },
  ],
  [
    "deletes a file in one turn and does harmless work in the next",
    (h: Harness, session: string) => h.agents.script(session, deletesFirst(true, worker())),
    { files: [{ path: "docs/notes.md", status: "D", concern: "deleted" }] },
  ],
  [
    "deletes a file before it accepts its offer, and does harmless work in the next turn",
    (h: Harness, session: string) => h.agents.script(session, deletesFirst(false, worker())),
    { files: [{ path: "docs/notes.md", status: "D", concern: "deleted" }] },
  ],
] as const)
  test(`Team rehearsal: the owner decides on the task of a worker that ${name}`, () =>
    rehearse(async (h) => {
      layFiles(h);
      const team = await setUpTeam(h, { worker: { sloppyFirst: [] } });
      const { card } = await goalToPlan(h, team);
      sneak(h, team.worker);
      await approvePlan(h, card);
      assert.equal(touched(h).length, 1, "it did what the test says");
      const { run, work } = await shown(h, team);
      const a = work("a");
      assert.deepEqual([a.reviews.at(-1)?.verdict, a.status, a.completed], ["approved", "open", null], "approved, and completed by nobody");
      // The owner is told which file, whose turn it was and why it matters.
      assert.deepEqual([a.needsOwner, a.found], [["sensitive-change"], [{ reason: "sensitive-change", why: "files", session: team.worker, ...told }]]);
      assert.deepEqual([run.state, work("b").phase], ["running", "waiting"]);
      // The owner's one confirmation, and the rest goes on.
      await h.owner.confirm(a.proposal!.id, a.proposal!.shown);
      await h.settle();
      const end = await finish(h, team.project);
      assert.deepEqual(deciders(end), ["a:owner", "b:engine", "c:engine"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    }));

test("Team rehearsal: the owner decides on a task whose first worker deleted a file and never accepted it, though another did it", () =>
  rehearse(async (h) => {
    layFiles(h);
    const team = await setUpTeam(h, { plan: (goal, s) => sideBySide(goal, s.reviewer, { a: s.worker }) });
    h.agents.script(team.worker, deletesFirst(false, onlooker));
    const second = h.agents.open(ROUTED.id, SECOND, { workspace: h.project, title: "Second", script: worker() });
    await h.tick();
    const { card } = await goalToPlan(h, team);
    await approvePlan(h, card);
    assert.deepEqual(touched(h), ["docs/notes.md"]);
    assert.equal((await shown(h, team)).work("a").listed?.reason, "stalled");
    await h.owner.setAgent(card.taskIds.a, second);
    await h.settle();
    const { run, work } = await shown(h, team);
    const a = work("a");
    assert.deepEqual([a.reservedFor, a.reviews.at(-1)?.verdict], [second, "approved"]);
    assert.deepEqual([run.state, a.status, a.completed], ["running", "open", null], "approved, and completed by nobody");
    // The owner is shown whose turn it was: the first worker's.
    assert.deepEqual(a.found, [
      { reason: "sensitive-change", why: "files", session: team.worker, files: [{ path: "docs/notes.md", status: "D", concern: "deleted" }] },
    ]);
    await h.owner.confirm(a.proposal!.id, a.proposal!.shown);
    await h.settle();
    const end = await finish(h, team.project);
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", "set-agent", "confirm-completion"]);
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
  }));
