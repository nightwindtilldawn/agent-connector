// Team, milestone M8 (docs/adr/0007-team-coordination-loop.md): the rehearsal. Test agents (test/team/agents.ts) work
// through a real engine (test/team/harness.ts) with no live agent, no provider request and no wall-clock wait.
//
// What passes today: the test agents and the harness themselves, and the baseline with Team off, which counts every
// step the owner has to take for three dependent tasks. The Team rehearsal is written as the target and marked todo
// until milestones M1 to M6 land; its failure variants are listed the same way.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PLAN_SCHEMA, type PlanProposal } from "../../src/api-types.ts";
import { AgentGone, type Script, type TurnTrace } from "./agents.ts";
import { chain, followBoard, runBaseline, SESSIONS, setUpBaseline } from "./baseline.ts";
import { demoFolder } from "./demo.ts";
import { Harness, REHEARSAL_START, ROUTED, STEADY } from "./harness.ts";
import { leader, reviewer, worker, workFile } from "./scripts.ts";

/** The engine's own log lines are not this test's output. */
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = () => {};
  try {
    return await run();
  } finally {
    console.log = log;
  }
}

/** A harness for one test, closed whatever happens. */
const rehearse = <T>(run: (h: Harness) => Promise<T>) =>
  quietly(async () => {
    const h = await Harness.open();
    try {
      return await run(h);
    } finally {
      await h.close();
    }
  });

/** A trace as short lines: who, what woke it, each call and how it came out, how the turn ended. */
const lines = (trace: readonly TurnTrace[]) =>
  trace.map((t) => `${t.session.split(":")[0]} [${t.woken.join(",")}] ${t.calls.map((c) => `${c.tool}=${c.outcome}`).join(" ")} -> ${t.ended ?? "gone"}`);

const WORKER_CLAIMS = "test-routed [owner] list_tasks=answered claim_task=pending-approval -> finished";
const WORKER_WORKS = "test-routed [owner] list_tasks=answered report_progress=ok report_progress=ok -> finished";
const REVIEWER_REVIEWS = "test-steady [owner] list_tasks=answered review_task=ok review_task=ok -> finished";

/** What the owner does, with Team off, for a task that passes its review at once: five steps. */
const ONE_TASK = ["message", "approve-claim", "message", "message", "confirm-completion"];
/** And for one whose first review asks for changes: two more messages. */
const ONE_TASK_SENT_BACK = ["message", "approve-claim", "message", "message", "message", "message", "confirm-completion"];
const BASELINE_OWNER_ACTIONS = ["create-tasks", ...ONE_TASK, ...ONE_TASK_SENT_BACK, ...ONE_TASK];

/** Each confirmed completion in the history: its task, and the kind of actor that decided it. */
const CONFIRMATIONS = "SELECT task, json_extract(actor, '$.kind') AS actor FROM work_events WHERE action = 'proposal-close' AND outcome = 'confirmed'";

/** What a run left in the ledger, with nothing random in it: ids are left out, times are kept. */
function digest(h: Harness) {
  const { db } = h.parts;
  const rows = (sql: string) =>
    db
      .prepare(sql)
      .all()
      .map((r) => ({ ...r }));
  return {
    owner: h.owner.actions,
    turns: lines(h.agents.trace),
    events: rows("SELECT at, action, outcome, reason, task, revision, json_extract(actor, '$.kind') AS actor FROM work_events ORDER BY seq"),
    tasks: rows("SELECT id, revision, updated_at FROM work_tasks ORDER BY id"),
    changes: rows("SELECT session, turn_at, end_at, status, files FROM turn_changes ORDER BY id"),
  };
}

test("a test agent reaches the engine only through its relay, at the trust its identity supports", () =>
  rehearse(async (h) => {
    const project = await h.owner.registerProject();
    await h.owner.settings(project, { mode: "ask" });
    const answers = new Map<string, any[]>();
    const asks: Script = async (turn) => {
      const who = await turn.call("whoami");
      const assign = await turn.call("assign_task", { designation: "none" });
      answers.set(turn.session.key, [who, assign]);
    };
    const steady = h.agents.open(STEADY.id, SESSIONS.leader, { workspace: h.project, title: "Steady", script: asks });
    const routed = h.agents.open(ROUTED.id, SESSIONS.worker, { workspace: h.project, title: "Routed", script: asks });
    await h.tick();
    await h.owner.say(steady, "Who are you?");
    await h.owner.say(routed, "Who are you?");
    assert.equal(await h.settle(), 2);

    const [steadyWho, steadyAssign] = answers.get(steady)!;
    const [routedWho, routedAssign] = answers.get(routed)!;
    assert.equal(steadyWho.ok, true);
    assert.equal(routedWho.ok, true);
    const found = JSON.stringify([steadyWho.result, routedWho.result]);
    assert.ok(found.includes(SESSIONS.leader) && found.includes(SESSIONS.worker), "each is told its own session");
    assert.match(JSON.stringify(steadyWho.result), /"corroborated"/);
    assert.match(JSON.stringify(routedWho.result), /"routing"/);
    assert.doesNotMatch(JSON.stringify(routedWho.result), /"corroborated"/);
    // A tool that needs corroborated identity runs for the one and is refused before it runs for the other.
    assert.equal(steadyAssign.ok, true, "the engine ran the tool (which then refused the made-up designation)");
    assert.equal(routedAssign.ok, false);
    assert.match(String(routedAssign.result), /assign_task needs corroborated identity/);

    // The agent API takes nothing without a grant, and nothing with the workbench's credential.
    const agentKey = readFileSync(join(h.dataDir, "agent-key"), "utf8").trim();
    const ungranted = await fetch(`${h.url}/api/v1/agent/tools/list_tasks`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-key": agentKey },
      body: JSON.stringify({ integration: STEADY.id, relayId: "relay-none", envSessionId: SESSIONS.leader, arguments: {} }),
    });
    assert.equal(ungranted.status, 401);
    assert.notEqual((await h.workbench("POST", "/api/v1/agent/tools/list_tasks", {})).status, 200);
    // Each session's own log is what the engine knows it by.
    const known = h.parts.db.prepare("SELECT key, cwd, title FROM sessions ORDER BY key").all() as Array<{ key: string; cwd: string; title: string }>;
    assert.deepEqual(
      known.map((s) => [s.key, s.title]),
      [
        [routed, "Routed"],
        [steady, "Steady"],
      ],
    );
  }));

test("baseline, Team off: three dependent tasks take the owner eighteen steps", () =>
  rehearse(async (h) => {
    const run = await runBaseline(h);
    assert.deepEqual(run.done, ["a", "b", "c"]);
    assert.deepEqual(run.ownerActions, BASELINE_OWNER_ACTIONS);
    assert.equal(run.ownerActions.length, 18);
    assert.deepEqual(
      h.owner.actions.filter((a) => a.phase === "setup").map((a) => a.action),
      ["register-project", "settings", "designate-reviewer"],
    );
    // Every turn was started by the owner's own message: with Team off nothing else starts one.
    assert.deepEqual(lines(h.agents.trace), [
      WORKER_CLAIMS,
      WORKER_WORKS,
      REVIEWER_REVIEWS,
      // Task b: sent back once, fixed, approved.
      WORKER_CLAIMS,
      WORKER_WORKS,
      REVIEWER_REVIEWS,
      WORKER_WORKS,
      REVIEWER_REVIEWS,
      WORKER_CLAIMS,
      WORKER_WORKS,
      REVIEWER_REVIEWS,
    ]);
    const { db } = h.parts;
    // The owner confirmed each completion: the history names the owner, and no other decider.
    const confirmed = db.prepare(`${CONFIRMATIONS} ORDER BY seq`).all();
    assert.deepEqual(
      confirmed.map((r) => ({ ...r })),
      ["a", "b", "c"].map((task) => ({ task, actor: "owner" })),
    );
    // Task b's review really was sent back: one verdict asking for changes, then an approval, by the same reviewer.
    const verdicts = db.prepare("SELECT task, state FROM work_reviews ORDER BY verdict_at").all() as Array<{ task: string; state: string }>;
    assert.deepEqual(
      verdicts.map((v) => `${v.task}:${v.state}`),
      ["a:approved", "b:changes-requested", "b:approved", "c:approved"],
    );
    // The worker's files are real, and the engine measured each turn's changes from the worker's own turn marks.
    for (const task of ["a", "b", "c"]) assert.match(readFileSync(join(h.project, workFile(task)), "utf8"), new RegExp(`- \\[x\\] 1: ${task} is documented`));
    const changed = (
      db.prepare("SELECT session, status, files FROM turn_changes ORDER BY id").all() as Array<{ session: string; status: string; files: string }>
    )
      .filter((r) => r.session === run.worker)
      .flatMap((r) => (JSON.parse(r.files) as Array<{ status: string; path: string }>).map((f) => `${r.status} ${f.status} ${f.path}`));
    assert.deepEqual(changed, ["complete A work/a.md", "complete A work/b.md", "complete M work/b.md", "complete A work/c.md"]);
    // Nothing went through agent messaging, and every reply was let through by the billing gate as included usage.
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM agent_messages").get() as { n: number }).n), 0);
  }));

test("the same scripts give the same run every time, to the millisecond", async () => {
  const once = () =>
    rehearse(async (h) => {
      await runBaseline(h);
      return digest(h);
    });
  const first = await once();
  const second = await once();
  assert.deepEqual(second, first);
  assert.equal(first.events.length > 30, true);
  assert.ok(
    first.events.every((e) => Number(e.at) >= REHEARSAL_START),
    "every record carries the rehearsal's clock",
  );
});

test("an engine stopped between turns and started again on the same ledger goes on, at no extra step for the owner", () =>
  rehearse(async (h) => {
    const b = await setUpBaseline(h);
    // Part way: task a done, task b claimed and proposed, its review not asked for yet.
    const part = await followBoard(h, b, { stopAfter: 9 });
    assert.deepEqual(part.done, ["a"]);
    await h.stop();
    assert.equal(h.running, false);
    await assert.rejects(h.owner.board(), /stopped/);
    await h.start();
    const run = await followBoard(h, b);
    assert.deepEqual(run.done, ["a", "b", "c"]);
    assert.deepEqual(run.ownerActions, BASELINE_OWNER_ACTIONS);
  }));

test("the engine stopping in the middle of a turn: the agent's calls are refused, it ends its turn, and the work resumes after a restart", () =>
  rehearse(async (h) => {
    const b = await setUpBaseline(h);
    // The worker's second turn is the one that does task a: stop the engine after its first call.
    h.agents.faults.beforeCall = async ({ session, turn, made }) => {
      if (session === b.worker && turn === 2 && made === 1) await h.stop();
    };
    await followBoard(h, b, { stopAfter: 4 });
    assert.equal(h.running, false);
    const cut = h.agents.trace.at(-1)!;
    assert.equal(cut.ended, "finished", "the agent itself was fine, and ended its turn in its own log");
    assert.deepEqual(
      cut.calls.map((c) => `${c.tool}=${c.outcome.split(":")[0]}`),
      ["list_tasks=answered", "report_progress=refused", "report_progress=refused"],
    );
    h.agents.faults.beforeCall = undefined;
    await h.start();
    // Nothing half-written: the claim stands and no completion was proposed. The file the worker wrote is there.
    const a = ((await h.owner.board()).tasks as any[]).find((t) => t.id === "a");
    assert.equal(a.claim.holder, b.worker);
    assert.equal(a.proposal, null);
    assert.ok(existsSync(join(h.project, workFile("a"))));
    const run = await followBoard(h, b);
    assert.deepEqual(run.done, ["a", "b", "c"]);
    // One more message than the baseline: the owner had to wake the worker again.
    assert.equal(run.ownerActions.length, BASELINE_OWNER_ACTIONS.length + 1);
  }));

test("an agent whose process ends mid-turn leaves no end mark, and its session is closed until it is opened again", () =>
  rehearse(async (h) => {
    const b = await setUpBaseline(h);
    h.agents.faults.beforeCall = ({ session, turn, made }) => {
      if (session === b.worker && turn === 2 && made === 1) throw new AgentGone();
    };
    await followBoard(h, b, { stopAfter: 4 });
    h.agents.faults.beforeCall = undefined;
    const cut = h.agents.trace.at(-1)!;
    assert.equal(cut.ended, null);
    const log = readFileSync(join(h.root, "agent-logs", ROUTED.id, `${SESSIONS.worker}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind: string; phase?: string; turn?: number });
    assert.deepEqual(
      log.filter((l) => l.kind === "turn" && l.turn === 2).map((l) => l.phase),
      ["start"],
    );
    // A closed session is not opened by anything: the owner's message is refused, and no turn runs.
    await assert.rejects(h.owner.say(b.worker, "Are you there?"), /isn't open/);
    assert.equal(await h.settle(), 0);
    h.agents.reopen(b.worker);
    const run = await followBoard(h, b);
    assert.deepEqual(run.done, ["a", "b", "c"]);
  }));

test("a delivery through the messenger starts a turn, and a refused or uncertain one is recorded as that", () =>
  rehearse(async (h) => {
    await h.owner.registerProject();
    const seen: string[][] = [];
    const key = h.agents.open(STEADY.id, SESSIONS.leader, {
      workspace: h.project,
      title: "Steady",
      script: async (turn) => {
        seen.push(turn.arrivals.map((a) => a.via));
        await turn.call("whoami");
      },
    });
    await h.tick();
    const send = async (text: string) => (await h.workbench("POST", "/api/v1/dev/messages", { to: key, text })).body as { id: string; state: string };
    const state = (id: string) => h.parts.messenger.journal.get(id)?.state;

    const taken = await send("one");
    assert.equal(taken.state, "queued");
    assert.equal(await h.settle(), 1);
    assert.deepEqual(seen, [["delivery"]]);
    assert.equal(h.agents.took(key, taken.id), true);
    assert.equal(state(taken.id), "observed", "settled from the session's own log of what its turn took");

    h.agents.faults.onDispatch = () => "refuse";
    const refused = await send("two");
    h.agents.faults.onDispatch = () => "uncertain";
    const uncertain = await send("three");
    h.agents.faults.onDispatch = undefined;
    assert.equal(await h.settle(), 0, "neither started a turn");
    assert.equal(state(refused.id), "failed");
    assert.equal(state(uncertain.id), "uncertain");

    // A closed session is refused before anything is handed over.
    h.agents.close(key);
    const closed = await send("four");
    assert.notEqual(closed.state, "queued");
    assert.equal(await h.settle(), 0);
  }));

test("the engine stopping right after a delivery was handed over: nothing is sent again, and the session's own log settles it", () =>
  rehearse(async (h) => {
    await h.owner.registerProject();
    const took: string[][] = [];
    const key = h.agents.open(STEADY.id, SESSIONS.leader, {
      workspace: h.project,
      title: "Steady",
      script: async (turn) => {
        took.push(turn.arrivals.map((a) => a.id));
        await turn.call("whoami");
      },
    });
    await h.tick();
    // The engine ends inside the hand-over: the agent has the message, and the engine never hears so.
    h.agents.faults.onDispatch = async () => {
      await h.stop();
      return "take" as const;
    };
    const complaint = console.error;
    console.error = () => {};
    try {
      await assert.rejects(h.workbench("POST", "/api/v1/dev/messages", { to: key, text: "one" }));
    } finally {
      console.error = complaint;
    }
    h.agents.faults.onDispatch = undefined;
    assert.deepEqual(h.agents.queued(), [key], "the session has it, and its turn is waiting");

    await h.start();
    const journal = () =>
      h.parts.db
        .prepare("SELECT id, state FROM agent_messages")
        .all()
        .map((r) => ({ ...r })) as Array<{ id: string; state: string }>;
    const [left] = journal();
    assert.equal(journal().length, 1);
    assert.notEqual(left.state, "observed", "the restarted engine doesn't know yet whether it arrived");
    assert.equal(await h.settle(), 1);
    assert.deepEqual(took, [[left.id]], "the session got it once: the restarted engine sent nothing again");
    assert.deepEqual(journal(), [{ id: left.id, state: "observed" }]);
  }));

test("the demo command only ever fills a folder of its own", () => {
  const root = mkdtempSync(join(tmpdir(), "ac-team-demo-guard-"));
  try {
    const own = join(root, "local", "agent-connector");
    const env = (data?: string) => ({ LOCALAPPDATA: join(root, "local"), ...(data !== undefined && { AGENT_CONNECTOR_DATA: data }) });
    const refusal = (data?: string) => {
      const r = demoFolder(env(data));
      return r.ok ? null : r.reason;
    };
    assert.match(refusal()!, /Set AGENT_CONNECTOR_DATA/);
    assert.match(refusal("  ")!, /Set AGENT_CONNECTOR_DATA/);
    assert.match(refusal(own)!, /own data folder/);
    assert.match(refusal(own.toUpperCase())!, /own data folder/);
    assert.match(refusal(join(own, "demo"))!, /own data folder/);
    assert.match(refusal(join(root, "local"))!, /own data folder/);
    // A folder with something in it that the demo didn't make is left alone.
    const used = join(root, "used");
    mkdirSync(used);
    writeFileSync(join(used, "ledger.db"), "");
    assert.match(refusal(used)!, /didn't make/);
    // Its own earlier demo is not written over either.
    writeFileSync(join(used, "team-demo.json"), "{}");
    assert.match(refusal(used)!, /already holds a demo/);
    // Serving opens it as it is, and is told so.
    assert.deepEqual(demoFolder(env(used), true), { ok: true, dir: used, filled: true });
    assert.match((demoFolder(env(own), true) as { reason: string }).reason, /own data folder/);
    const fresh = join(root, "fresh");
    assert.deepEqual(demoFolder(env(fresh)), { ok: true, dir: fresh, filled: false });
    assert.equal(existsSync(fresh), false, "asking creates nothing");
    mkdirSync(fresh);
    assert.deepEqual(demoFolder(env(fresh)), { ok: true, dir: fresh, filled: false });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- The target. Each is turned on as its milestones land: the todo mark is then removed, never the test. ----

/** The plan the test leader proposes: the same chain as the baseline, with the worker and the reviewer named. */
const plan = (workerKey: string, reviewerKey: string): PlanProposal => ({
  schema: PLAN_SCHEMA,
  workstream: { create: { name: "Rehearsal", purpose: "Three dependent tasks for the Team rehearsal." } },
  tasks: chain("").map((t) => ({
    key: t.id as string,
    title: t.title,
    objective: t.objective,
    acceptance: t.acceptance,
    dependencies: t.dependencies as string[],
    agent: workerKey,
    reviewer: reviewerKey,
  })),
});

/**
 * The owner's Team routes, as this test expects them before they exist. Milestones M2 (runs) and M4 (plans) decide
 * the real paths and bodies: change them here, in one place, when those land.
 */
const TEAM = {
  runs: "/api/v1/team/runs",
  plans: "/api/v1/team/plans",
};

test(
  "Team rehearsal: one goal and one approval lead to three dependent tasks implemented, reviewed and completed",
  { todo: "needs milestones M1 to M6: runs, propose_plan, plan offers, reviewed completion and wake-ups" },
  () =>
    rehearse(async (h) => {
      const { owner, agents } = h;
      const project = await owner.registerProject();
      await owner.settings(project, { mode: "ask", acceptance: "owner-after-review", team: "ask" });
      const leaderKey = `${STEADY.id}:${SESSIONS.leader}`;
      const workerKey = `${ROUTED.id}:${SESSIONS.worker}`;
      const reviewerKey = `${STEADY.id}:${SESSIONS.reviewer}`;
      agents.open(STEADY.id, SESSIONS.leader, { workspace: h.project, title: "Leader", script: leader({ plan: plan(workerKey, reviewerKey) }) });
      // In a run the worker only accepts what it is offered, and its first try at task b leaves a criterion out.
      agents.open(ROUTED.id, SESSIONS.worker, { workspace: h.project, title: "Worker", script: worker({ sloppyFirst: ["b"] }) });
      agents.open(STEADY.id, SESSIONS.reviewer, { workspace: h.project, title: "Reviewer", script: reviewer() });
      await h.tick();
      const leads = await owner.designate(project, leaderKey, "leader");
      await owner.designate(project, reviewerKey, "reviewer");

      owner.phase = "run";
      // 1. The goal.
      await owner.act("start-run", "POST", TEAM.runs, { action: "start", project, leader: leads, goal: "Do a, then b, then c." });
      await h.settle();
      // 2. The one approval, of exactly the plan shown.
      const shown = ((await owner.read(`${TEAM.plans}?project=${encodeURIComponent(project)}`)).plans as any[]).find((p) => p.state === "proposed");
      assert.ok(shown, "the leader's plan is waiting for the owner");
      await owner.act("approve-plan", "POST", TEAM.plans, { action: "approve", plan: shown.id, revision: shown.revision });
      await h.settle({ idleAdvances: 6 });

      const tasks = (await owner.board()).tasks as any[];
      assert.equal(tasks.length, 3);
      assert.ok(
        tasks.every((t) => t.status === "done"),
        "all three tasks are done",
      );
      assert.deepEqual(owner.runActions, ["start-run", "approve-plan"], "the owner did nothing else");
      const { db } = h.parts;
      const verdicts = db.prepare("SELECT state FROM work_reviews ORDER BY verdict_at").all() as Array<{ state: string }>;
      assert.deepEqual(
        verdicts.map((v) => v.state),
        ["approved", "changes-requested", "approved", "approved"],
      );
      // No turn was started by the owner, and the history names the project's rule as the decider of each completion.
      assert.ok(h.agents.trace.every((t) => t.woken.every((via) => via === "delivery")));
      const deciders = db.prepare(`${CONFIRMATIONS} ORDER BY seq`).all() as Array<{ task: string; actor: string }>;
      assert.equal(deciders.length, 3);
      assert.ok(deciders.every((d) => d.actor !== "owner"));
    }),
);

test("Team rehearsal: the engine stops mid-turn and the run goes on after a restart", { todo: "needs M1 (turn records) and M6 (wake-ups)" });
test("Team rehearsal: the engine stops right after a wake-up was sent, and never sends it again", { todo: "needs M6 (wake-ups)" });
test("Team rehearsal: paused, nothing is sent; resumed, the run goes on", { todo: "needs M2 (pause) and M6 (wake-ups)" });
test("Team rehearsal: at the turn limit wake-ups wait, and a raised limit lets the run finish", { todo: "needs M2 (turn limit) and M6 (wake-ups)" });
test("Team rehearsal: two sessions blocking each other are shown to the leader and the owner", { todo: "needs M3 (the leader's view)" });
test("Team rehearsal: a leader replaced halfway leads the rest of the run", { todo: "needs M2 (runs) and M4 (plans)" });
