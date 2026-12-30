// The same reviewer session across rounds (docs/team-headless-sessions.md), rehearsed with test agents and a real
// engine. A task's reviewer is a headless session: its process exits when its turn is done. Where the owner delegated
// worker creation for the task, the engine takes that same session up again for the next round instead of naming
// another reviewer, and the page says so. Where the session can't be taken up, another reviewer is named under the
// owner's policy as before, and the page says that, with the reason.
//
// No agent is a real one, the ledger is a temporary one, and no client or provider is started or called: the test
// agent's adapter makes and reopens sessions of the rehearsal itself.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLAN_SCHEMA, type PlanProposal } from "../../src/api-types.ts";
import { type Script, TEST_HEADLESS, type TestAgentSpec, type ToolAnswer } from "./agents.ts";
import { verdicts } from "./checks.ts";
import { type Harness, rehearse } from "./harness.ts";
import { leader, reviewer, worker } from "./scripts.ts";
import { night, type TwoStreams, twoStreams } from "./streams.ts";

/** A third test agent, whose client runs sessions with nobody at them and can take one up again. */
const HEADLESS: TestAgentSpec = { id: "test-headless", name: "Headless", identity: "corroborated", headless: true };
const QUIET = "abababab-0000-4000-8000-000000000007";
const AGENTS = { agents: [HEADLESS] };

/** One task with two criteria, so that a first attempt can leave one out and be sent back. */
const plan = (scope: string, agent: string, by: string): PlanProposal => ({
  schema: PLAN_SCHEMA,
  workstream: { existing: scope },
  tasks: [{ key: "a", title: "Task a", objective: "Write a.", acceptance: ["a exists", "a is indexed"], dependencies: [], agent, reviewer: by }],
});

const rows = <T>(h: Harness, sql: string, ...args: string[]) => h.parts.db.prepare(sql).all(...args) as T[];
/** What the run's history says became of the reviewer between rounds, oldest first. */
const rounds = (h: Harness, run: string) =>
  rows<{ detail: string }>(h, "SELECT detail FROM team_run_events WHERE run = ? AND action = 'reviewer-round' ORDER BY seq", run).map(
    (e) => JSON.parse(e.detail) as { task: string; proposal: string; session: string; outcome: string; reason?: string },
  );
/** Each verdict on task a, oldest first: who gave it, on which proposal. */
const given = (h: Harness) =>
  rows<{ session: string; state: string; proposal: string }>(
    h,
    "SELECT session, state, proposal FROM work_reviews WHERE task LIKE '%-a' AND verdict_seq IS NOT NULL ORDER BY verdict_at, verdict_seq",
  );

interface Stage extends TwoStreams {
  run: string;
  /** The headless reviewer's session. */
  quiet: string;
  /** The owner's delegation for task a. */
  delegation: string;
  task: { id: string; revision: number };
}

/**
 * Search's one task is done by its worker, which leaves a criterion out at first, and reviewed by a headless session
 * the owner designated: it exits after each of its turns. The project has a second reviewer, there all the time. The
 * owner's policy lets the engine name another reviewer after a minute, and the owner delegated worker creation for
 * the task, on the headless agent's own adapter.
 */
async function stage(h: Harness, afterFirstVerdict?: (quiet: string) => void): Promise<Stage> {
  const s = await twoStreams(h);
  const { owner } = h;
  owner.phase = "setup";
  await owner.settings(s.project, { offers: "designated" });
  // A delegated start needs a provider-managed connection for its adapter: the owner's own choice in Billing.
  const billing = await owner.read("/api/v1/billing");
  const rule = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
  await owner.act("billing", "POST", "/api/v1/billing", { revision: billing.revision ?? 0, provider: HEADLESS.id, rule, acceptProviderBilling: true });
  const reviews = reviewer();
  let told = false;
  const exits: Script = async (turn) => {
    await reviews(turn);
    if (!told && verdicts(h).includes("a:changes-requested")) {
      told = true;
      afterFirstVerdict?.(turn.session.key);
    }
    // Its process is gone when its turn is done, as a client that was run for one conversation and one delivery.
    h.agents.close(turn.session.key);
  };
  const quiet = h.agents.open(HEADLESS.id, QUIET, { workspace: h.project, title: "Headless reviewer", script: exits });
  await h.tick();
  await s.grant(s.search, quiet, "reviewer");
  owner.phase = "run";
  h.agents.script(s.workA, worker({ sloppyFirst: ["a"] }));
  h.agents.script(s.leadA, leader({ plan: () => plan(s.search, s.workA, quiet) }));

  const run = await s.start(s.search, "Make search find a.", 60, { minutes: 600, graceMinutes: 1, reviewers: "any" });
  await h.settle();
  const { card } = await owner.plans(run.id);
  assert.ok(card, "the leader's plan waits for the owner");
  await owner.approvePlan(card.plan);

  // The owner's delegation for the task, given as the desktop app gives it: a reviewed choice of the headless agent.
  const path = "/api/v1/workbench/team-workers";
  const { token } = await owner.act("preview-start", "POST", "/api/v1/workbench/native-sessions", { action: "preview", project: s.project });
  await owner.act("read-models", "POST", "/api/v1/workbench/native-sessions", { action: "models", token, id: HEADLESS.id });
  const view = await owner.act("view-workers", "POST", path, { action: "view", run: run.id });
  const [t] = view.tasks as Array<{ task: string; revision: number; designation: string; binding: string; agent: string | null }>;
  assert.ok(t, "the run's task can be delegated");
  const granted = await owner.act("delegate-workers", "POST", path, {
    action: "grant",
    run: run.id,
    task: t.task,
    revision: t.revision,
    designation: t.designation,
    binding: t.binding,
    replace: t.agent,
    reuse: [],
    choices: [{ token, id: HEADLESS.id, model: TEST_HEADLESS.model }],
    minutes: 60,
    simultaneous: 1,
    total: 4,
  });
  const delegation = (granted.grants as Array<{ id: string; task: string }>).find((g) => g.task === t.task)?.id;
  assert.ok(delegation, "the owner's delegation stands");
  return { ...s, run: run.id, quiet, delegation, task: { id: t.task, revision: t.revision } };
}

/** The task as the owner's page shows it. */
async function shownTask(s: Stage) {
  const run = (await s.runs()).find((r) => r.id === s.run);
  const work = run?.work.find((w) => w.key === "a");
  assert.ok(run && work);
  return { run, work };
}

test("Headless review: a review goes two rounds with the same reviewer session, taken up again by the engine instead of naming another", () =>
  rehearse(async (h) => {
    const s = await stage(h);
    await night(h, 90, async () => verdicts(h).includes("a:approved"));

    // Two rounds, both by the headless session the task named: sent back once, then approved.
    const found = given(h);
    assert.deepEqual(
      found.map((v) => [v.session, v.state]),
      [
        [s.quiet, "changes-requested"],
        [s.quiet, "approved"],
      ],
    );
    // For the second round the engine took that session up again, once, and couldn't-resume is said nowhere.
    const said = rounds(h, s.run);
    assert.deepEqual(
      said.filter((r) => r.proposal === found[1].proposal).map((r) => [r.session, r.outcome]),
      [[s.quiet, "resumed"]],
    );
    assert.deepEqual(
      said.filter((r) => r.outcome !== "resumed"),
      [],
    );
    assert.ok(h.agents.headless.resumed.length >= 1 && h.agents.headless.resumed.every((key) => key === s.quiet), JSON.stringify(h.agents.headless.resumed));
    // Nobody was named in its place though another reviewer was there all the time, and nothing new was started.
    assert.deepEqual((await h.owner.autonomy(s.run)).acts, []);
    assert.equal(rows(h, "SELECT 1 FROM work_reviews WHERE session = ?", s.seesA).length, 0);
    assert.deepEqual(h.agents.headless.opened, []);
    assert.equal(rows<{ reviewer: string }>(h, "SELECT reviewer FROM team_run_tasks WHERE task = ?", s.task.id)[0].reviewer, s.quiet);
    // Each resume is a receipt under the owner's delegation for that task, counted as a start and holding nothing.
    const receipts = rows<{ caller: string; action: string; state: string; session: string | null; permission: string }>(
      h,
      "SELECT caller, action, state, session, permission FROM team_worker_requests WHERE run = ? ORDER BY created",
      s.run,
    );
    assert.equal(receipts.length, h.agents.headless.resumed.length);
    for (const r of receipts) assert.deepEqual({ ...r }, { caller: "engine", action: "create", state: "released", session: null, permission: s.delegation });

    // The page's review history says which it was, round by round.
    const { work } = await shownTask(s);
    assert.deepEqual(
      work.reviewRounds?.map((r) => [r.reviewer, r.verdict, r.continuity, r.reason]),
      [
        [s.quiet, "changes-requested", "first", undefined],
        [s.quiet, "approved", "resumed", undefined],
      ],
    );
  }, AGENTS));

test("Headless review: a reviewer session that can't be taken up again is replaced under the owner's policy, and the record says why", () =>
  rehearse(async (h) => {
    // After its first verdict the reviewer's client loses the conversation: there is nothing to take up.
    const s = await stage(h, (quiet) => h.agents.forget(quiet));
    await night(h, 90, async () => verdicts(h).includes("a:approved"));

    const found = given(h);
    assert.deepEqual(
      found.map((v) => [v.session, v.state]),
      [
        [s.quiet, "changes-requested"],
        [s.seesA, "approved"],
      ],
    );
    // The engine tried the same session first and recorded once why it couldn't. Its client was never reached for it.
    const said = rounds(h, s.run).filter((r) => r.proposal === found[1].proposal);
    assert.deepEqual(
      said.map((r) => [r.session, r.outcome, r.reason]),
      [[s.quiet, "not-resumed", "gone"]],
    );
    const before = rounds(h, s.run).filter((r) => r.proposal !== found[1].proposal && r.outcome === "resumed").length;
    assert.equal(h.agents.headless.resumed.length, before);
    assert.deepEqual(h.agents.headless.opened, []);
    // Then what happened before this existed: after the owner's grace time another designated reviewer was named,
    // and the act keeps the reason with it.
    const acts = (await h.owner.autonomy(s.run)).acts;
    assert.deepEqual(
      acts.map((a) => [a.kind, a.detail.from, a.detail.to, a.detail.notResumed]),
      [["replace-reviewer", s.quiet, s.seesA, "gone"]],
    );
    // The page's review history says the reviewer was replaced, and why the first one wasn't resumed.
    const { work } = await shownTask(s);
    assert.deepEqual(
      work.reviewRounds?.map((r) => [r.reviewer, r.verdict, r.continuity, r.reason]),
      [
        [s.quiet, "changes-requested", "first", undefined],
        [s.seesA, "approved", "replaced", "gone"],
      ],
    );
  }, AGENTS));

test("Headless review: a leader's request for a headless session goes through team_run to the worker delegation, and is refused with the reason while the task's worker is there", () =>
  rehearse(async (h) => {
    const s = await stage(h);
    // One turn of the leader in which it asks for a session for the task, begun by the owner's own message.
    const answers: ToolAnswer[] = [];
    const itself = leader({ plan: () => plan(s.search, s.workA, s.quiet) });
    let asked = false;
    h.agents.script(s.leadA, async (turn) => {
      if (asked) return itself(turn);
      asked = true;
      const view = (await turn.call("list_tasks")).result;
      const named = { run: view.run.id, designation: view.run.designation, task: s.task.id, revision: s.task.revision, grant: s.delegation };
      const start = { ...named, action: "start-session", provider: HEADLESS.id, model: TEST_HEADLESS.model, request: "session-1" };
      answers.push(await turn.call("team_run", start));
      // The same request again is the same receipt, and an action the tool doesn't have is no request at all.
      answers.push(await turn.call("team_run", start));
      answers.push(await turn.call("team_run", { ...named, action: "resume-session", creation: "nothing", request: "session-2" }));
      answers.push(await turn.call("team_run", { ...named, action: "start-session", request: "session-3" }));
    });
    await h.owner.say(s.leadA, "Please ask for a session for the task.");
    await h.settle({ idleAdvances: 0 });
    assert.equal(answers.length, 4, "the leader had its turn");
    const [first, again, resume, invalid] = answers.map((a) => a.result);
    // The task's named worker is there, so the delegation starts nothing in its place: the worker tool's own rule.
    assert.deepEqual([first.ok, first.code], [false, "worker-available"], JSON.stringify(first));
    assert.match(first.refused, /named worker is available/);
    // Asked again, it is answered its receipt: refused, and nothing is tried a second time.
    assert.deepEqual([again.ok, again.state], [false, "refused"], JSON.stringify(again));
    assert.equal(resume.ok, false);
    assert.deepEqual([invalid.ok, invalid.code], [false, "invalid"]);
    // Nothing was started for the leader. (The engine may have taken the reviewer's own session up meanwhile.)
    assert.deepEqual(h.agents.headless.opened, []);
    assert.ok(h.agents.headless.resumed.every((key) => key === s.quiet));
    // Each request left its receipt under the delegation, as a worker action does, and none of them a session.
    const receipts = rows<{ request: string; state: string; session: string | null }>(
      h,
      "SELECT request, state, session FROM team_worker_requests WHERE run = ? AND caller = ? ORDER BY created",
      s.run,
      s.leadA,
    );
    assert.deepEqual(
      receipts.map((r) => [r.request, r.state, r.session]),
      [
        ["session-1", "refused", null],
        ["session-2", "refused", null],
      ],
    );
  }, AGENTS));
