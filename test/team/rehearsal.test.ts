// Team, milestone M8 (docs/adr/0007-team-coordination-loop.md): the rehearsal. Test agents (test/team/agents.ts) work
// through a real engine (test/team/harness.ts) with no live agent, no provider request and no wall-clock wait.
//
// What passes today: the test agents and the harness themselves; the baseline with Team off, which counts every step
// the owner has to take for three dependent tasks; and the whole Team rehearsal, where one goal and one approval are
// all the owner does and the engine's own wake-ups start every turn, with its failure variants.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { TEAM_REFUSALS } from "../../src/team-runs.ts";
import { AgentGone, type Script, type TurnTrace } from "./agents.ts";
import { followBoard, runBaseline, SESSIONS, setUpBaseline } from "./baseline.ts";
import { demoFolder } from "./demo.ts";
import { type Harness, REHEARSAL_START, rehearse, ROUTED, STEADY } from "./harness.ts";
import { courier, leader, onlooker, reviewer, stuck, workFile, worker } from "./scripts.ts";
import {
  account,
  approvePlan,
  type Finish,
  finish,
  GOAL,
  goalToPlan,
  problems,
  setUpTeam,
  shown,
  sideBySide,
  type Team,
  TEAM_LEADER,
  teamPlan,
} from "./team.ts";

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
    records: rows("SELECT session, started_at, ended_at, ended, changes FROM turn_records ORDER BY id"),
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
    // The engine kept a record of every turn, from the marks each session wrote in its own log.
    assert.deepEqual(
      db
        .prepare("SELECT ended, COUNT(*) AS n FROM turn_records GROUP BY ended")
        .all()
        .map((r) => ({ ...r })),
      [{ ended: "finished", n: h.agents.trace.length }],
    );
    // Nothing went through agent messaging, and every reply was let through by the billing gate as included usage.
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM agent_messages").get() as { n: number }).n), 0);
    // Read as the end of a Team run, this is what Team has to take off the owner. The work itself has no fault: every
    // task done after those it depends on, each approved by a session that never held it.
    assert.deepEqual(problems(await finish(h, run.project)), [
      "the owner acted 18 time(s) where 2 are enough (start-run, approve-plan)",
      "a was completed by the owner",
      "b was completed by the owner",
      "c was completed by the owner",
      "the owner's messages started 11 of 11 turns",
      "there is no run",
    ]);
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
    // The engine saw its process gone, twice, with no end in its log: the turn is recorded as cut off.
    const last = h.parts.db.prepare("SELECT ended FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(b.worker) as { ended: string };
    assert.equal(last.ended, "interrupted");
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

// ---- Team. ----

test("Team: the owner's goal reaches the leader, and one approval of its plan creates three dependent tasks with their named sessions", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    const { run, card } = await h.handsOff(() => goalToPlan(h, team));
    assert.equal(run.leaderSession, team.leader);
    // The leader read the run in its own list_tasks and answered with propose_plan, through its relay.
    assert.deepEqual(lines(h.agents.trace), ["test-steady [delivery] list_tasks=answered propose_plan=received -> finished"]);
    // The owner is shown the plan the leader made of the goal, and that nothing stands in its way.
    assert.deepEqual(card.workstream, { kind: "create", name: "Rehearsal", purpose: GOAL });
    assert.deepEqual([card.approvable, card.conflicts, card.notes], [true, [], []]);
    assert.deepEqual(
      card.sessions
        .map((s) => ({ session: s.session, does: s.does, reviews: s.reviews, listed: s.listed, inProject: s.inProject }))
        .sort((a, b) => (a.session < b.session ? -1 : 1)),
      [
        { session: team.worker, does: ["a", "b", "c"], reviews: [], listed: "yes", inProject: true },
        { session: team.reviewer, does: [], reviews: ["a", "b", "c"], listed: "yes", inProject: true },
      ].sort((a, b) => (a.session < b.session ? -1 : 1)),
    );
    assert.equal(card.sessions.find((s) => s.session === team.reviewer)?.reviewerDesignated, true);
    assert.deepEqual((await h.owner.board()).tasks, [], "a proposal creates nothing");

    // The approval by itself, before the engine's next pass.
    await h.handsOff(() => h.owner.approvePlan(card.plan));
    const ids = Object.fromEntries(["a", "b", "c"].map((key) => [key, card.taskIds[key]]));
    const tasks = (await h.owner.board()).tasks as Array<{ id: string; title: string; dependencies: string[] }>;
    assert.deepEqual(
      tasks.map((t) => [t.id, t.title, t.dependencies]).sort(),
      [
        [ids.a, "Task a", []],
        [ids.b, "Task b", [ids.a]],
        [ids.c, "Task c", [ids.b]],
      ].sort(),
    );
    const [after] = await h.owner.runs(team.project);
    assert.deepEqual(
      after.tasks.map((t) => [t.key, t.task, t.agent, t.reviewer]),
      ["a", "b", "c"].map((key) => [key, ids[key], team.worker, team.reviewer]),
    );
    assert.equal((await h.owner.plans(run.id)).needsPlan, false);
    assert.deepEqual(h.owner.runActions, ["start-run", "approve-plan"]);
    // The approval offered the one task that is ready.
    assert.deepEqual(
      ["a", "b", "c"].map((key) => after.work.find((w) => w.key === key)!.phase),
      ["offered", "waiting", "waiting"],
    );
    assert.equal(h.agents.trace.length, 1);
  }));

test("inside a hands-off part of a rehearsal the engine's own parts are out of the test's reach", () =>
  rehearse(async (h) => {
    await h.handsOff(async () => {
      assert.throws(() => h.parts, /hands off/);
      assert.deepEqual((await h.owner.board()).tasks, [], "the owner's routes still answer");
    });
    assert.ok(h.parts.db);
  }));

test("the reading of a run's end names each thing that isn't as Team promises, and nothing else", () => {
  const completion = (task: string) => ({ task, by: "policy", holders: ["w"], counting: [{ session: "r", verdict: "approved" }] });
  const good = (): Finish => ({
    ownerActions: ["start-run", "approve-plan"],
    tasks: [
      { id: "a", status: "done", dependencies: [] },
      { id: "b", status: "done", dependencies: ["a"] },
    ],
    completions: [completion("a"), completion("b")],
    turns: 7,
    turnsFromOwner: 0,
    turnsFromDeliveries: 7,
    run: { state: "ended", reason: "completed", turnsUsed: 7, turnLimit: 30 },
  });
  assert.deepEqual(problems(good()), []);
  const wrong = (change: (f: Finish) => void) => {
    const f = good();
    change(f);
    return problems(f);
  };
  assert.deepEqual(
    wrong((f) => f.ownerActions.splice(1, 0, "message")),
    ["the owner acted 3 time(s) where 2 are enough (start-run, approve-plan)"],
  );
  assert.deepEqual(
    wrong((f) => f.completions.reverse()),
    ["b was completed before a, which it depends on"],
  );
  assert.deepEqual(
    wrong((f) => {
      f.tasks[1].status = "open";
      f.completions.pop();
    }),
    ["b is open", "b has no confirmed completion"],
  );
  assert.deepEqual(
    wrong((f) => {
      f.completions[0].by = "owner";
    }),
    ["a was completed by the owner"],
  );
  assert.deepEqual(
    wrong((f) => {
      f.completions[0].counting = [];
    }),
    ["a was completed without a counting approval"],
  );
  assert.deepEqual(
    wrong((f) => f.completions[0].counting.push({ session: "r", verdict: "changes-requested" })),
    ["a was completed without a counting approval"],
  );
  assert.deepEqual(
    wrong((f) => f.completions[1].holders.push("r")),
    ["b was approved by a session that held it"],
  );
  assert.deepEqual(
    wrong((f) => {
      f.turnsFromOwner = 1;
    }),
    ["the owner's messages started 1 of 7 turns"],
  );
  assert.deepEqual(
    wrong((f) => {
      f.run = { state: "running", reason: null, turnsUsed: 30, turnLimit: 30 };
    }),
    ["the run is running, not completed", "the run used 30 of 30 turns"],
  );
  assert.deepEqual(
    wrong((f) => {
      f.run!.turnsUsed = 6;
    }),
    ["7 turns were started by deliveries and 6 were counted"],
  );
});

/** A second worker, for a run that needs two. */
const SECOND = "dddddddd-0000-4000-8000-000000000004";

/** The verdicts given in a run, in order, by the plan's own names. */
const verdicts = (h: Harness) =>
  (h.parts.db.prepare("SELECT task, state FROM work_reviews ORDER BY verdict_at").all() as Array<{ task: string; state: string }>).map(
    (v) => `${v.task.split("-").at(-1)}:${v.state}`,
  );
/** Task b is sent back once in every rehearsal that doesn't say otherwise. */
const VERDICTS = ["a:approved", "b:changes-requested", "b:approved", "c:approved"];

/** Who decided each completion, in order: the task, and the kind of actor. */
const deciders = (f: Finish) => f.completions.map((c) => `${c.task.split("-").at(-1)}:${c.by}`);

/** The wake-ups the owner is shown for the project's latest run, as "reason+reason state", or the hold while one waits. */
async function wakes(h: Harness, team: Team, session: string): Promise<string[]> {
  const [run] = await h.owner.runs(team.project);
  return (await h.owner.wakes(run.id)).filter((w) => w.recipient === session).map((w) => `${w.causes.map((c) => c.reason).join("+")} ${w.hold ?? w.state}`);
}

/** Runs `act` once, at the first call that matches. The answer says whether it ever ran. */
function once(h: Harness, at: { session: string; turn?: number; made?: number; tool?: string }, act: () => void | Promise<void>): () => boolean {
  let ran = false;
  h.agents.faults.beforeCall = async (call) => {
    if (ran || call.session !== at.session) return;
    if ((at.turn ?? call.turn) !== call.turn || (at.made ?? call.made) !== call.made || (at.tool ?? call.tool) !== call.tool) return;
    ran = true;
    await act();
  };
  return () => ran;
}

/** A script that acts when the owner writes to it, and otherwise only looks. */
const whenAsked =
  (script: Script): Script =>
  (turn) =>
    turn.arrivals.some((a) => a.via === "owner") ? script(turn) : onlooker(turn);

test("Team rehearsal: one goal and one approval lead to three dependent tasks implemented, reviewed and completed", (t) =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    await h.handsOff(async () => {
      const { card } = await goalToPlan(h, team);
      await approvePlan(h, card);
    });
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan"]);
    assert.equal(end.tasks.length, 3);
    // Task b really was sent back once: its reviewer asked for changes before it approved.
    assert.deepEqual(verdicts(h), VERDICTS);
    // Every turn was started by a delivery the engine made, and none was left waiting or unsure.
    assert.ok(h.agents.trace.every((t) => t.woken.every((via) => via === "delivery") && t.ended === "finished"));
    assert.deepEqual([end.turns, end.turnsFromDeliveries, end.run?.turnsUsed], [12, 12, 12]);
    const rows = (sql: string) =>
      h.parts.db
        .prepare(sql)
        .all()
        .map((r) => Object.values(r).join(" "));
    assert.deepEqual(rows("SELECT DISTINCT state FROM agent_messages"), ["observed"]);
    // Who was woken, and for what. The last task's end ends the run, so the leader isn't told of it.
    assert.deepEqual(await wakes(h, team, team.leader), ["plan-requested answered", "plan-decided answered", "task-done answered", "task-done answered"]);
    assert.deepEqual(await wakes(h, team, team.worker), [
      "task-offered answered",
      "task-offered answered",
      "changes-requested answered",
      "task-offered answered",
    ]);
    assert.deepEqual(await wakes(h, team, team.reviewer), Array(4).fill("review-ready answered"));
    // The worker's view shows the offer, and accepting it makes the claim at once, under Ask, at routing trust.
    const accepts = "test-routed [delivery] list_tasks=answered claim_task=active report_progress=ok report_progress=ok -> finished";
    assert.equal(lines(h.agents.trace).filter((l) => l === accepts).length, 3);
    assert.deepEqual(rows("SELECT DISTINCT maker, state FROM work_offers"), ["plan accepted"]);
    assert.deepEqual(rows("SELECT DISTINCT basis, state FROM work_claims"), ["plan-offer completed"]);
    // What the engine did to the tasks by itself, whole: each completion offers the next task in its own moment.
    const own = h.parts.db
      .prepare(
        "SELECT at, action, outcome, json_extract(actor, '$.component') AS by FROM work_events WHERE json_extract(actor, '$.kind') = 'engine' ORDER BY seq",
      )
      .all() as Array<{ at: number; action: string; outcome: string; by: string }>;
    const completes = ["proposal-close confirmed team-rule", "claim-end completed team-rule"];
    assert.deepEqual(
      own.map((e) => `${e.action} ${e.outcome} ${e.by}`),
      ["offer pending team", ...completes, "offer pending team", ...completes, "offer pending team", ...completes],
    );
    assert.equal(own[3].at, own[2].at);
    assert.equal(own[6].at, own[5].at);
    // The same in words, printed with the result: what the owner can read as the proof.
    const told = await account(h, team);
    const task = (key: string, given: string) =>
      `Task ${key}: worker test-routed:bbbbbbbb; reviewer test-steady:cccccccc; verdicts ${given}; completed by the project's rule.`;
    assert.deepEqual(told, [
      `Goal: "${GOAL}"`,
      "The owner acted 2 times: start-run, approve-plan.",
      "12 of 30 turns used. 12 turns ran, and 12 wake-ups were answered.",
      task("a", "approved"),
      task("b", "changes-requested, then approved"),
      task("c", "approved"),
      "The run ended: completed.",
    ]);
    for (const line of told) t.diagnostic(line);
  }));

test("Team rehearsal: an engine stopped and started again after every step loses nothing and asks the owner for nothing", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    let restarts = 0;
    const stepwise = async () => {
      for (let idle = 0; idle < 3; restarts++) {
        const ran = await h.agents.run();
        await h.tick();
        await h.stop();
        await h.start();
        if (ran || h.agents.queued().length) idle = 0;
        else {
          idle++;
          h.advance(61_000);
        }
      }
    };
    const run = await h.owner.startRun(team.project, GOAL, team.leads);
    await stepwise();
    await h.owner.approvePlan((await h.owner.plans(run.id)).card!.plan);
    await stepwise();
    assert.ok(restarts > 12, `${restarts} restarts`);
    assert.deepEqual(problems(await finish(h, team.project)), []);
    assert.deepEqual(verdicts(h), VERDICTS);
  }));

// The engine can't measure what a turn changed when it wasn't running from that turn's start to its end. So the task
// the turn worked on needs the owner, who is told why. Nothing else does.
for (const [name, back] of [
  ["is back before the turn's next call", true],
  ["is away until the turn is over", false],
] as const)
  test(`Team rehearsal: the engine stops mid-turn and the run goes on after a restart (it ${name})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      const { card } = await goalToPlan(h, team);
      // The worker's second turn does task b: the engine stops after it accepted the offer.
      const stopped = once(h, { session: team.worker, turn: 2, made: 2 }, async () => {
        await h.stop();
        if (back) await h.start();
      });
      await approvePlan(h, card);
      assert.equal(stopped(), true);
      assert.equal(h.running, back);
      if (!back) {
        assert.deepEqual(
          h.agents.trace.at(-1)!.calls.map((c) => c.outcome.split(":")[0]),
          ["answered", "active", "refused", "refused"],
        );
        await h.start();
        // Its claim stands, and its turn ended with it unfinished.
        assert.equal((await shown(h, team)).work("b").claim?.state, "active");
        await h.settle();
        assert.equal((await wakes(h, team, team.worker))[2], "work-open answered");
      }
      const { run, work } = await shown(h, team);
      assert.equal(run.state, "running");
      const b = work("b");
      assert.deepEqual([b.status, b.reviews.at(-1)?.verdict, b.needsOwner], ["open", "approved", ["unassessed"]]);
      assert.deepEqual(b.found, [{ reason: "unassessed", why: "not-measured", session: team.worker, files: [] }]);
      assert.ok(b.can.includes("confirm"));
      assert.deepEqual([work("a").completed?.by, work("c").phase], ["rule", "waiting"]);
      // The turn itself is closed from the agent's own log.
      const records = h.parts.db.prepare("SELECT ended, changes FROM turn_records WHERE session = ? ORDER BY id").all(team.worker);
      assert.deepEqual({ ...records[1] }, { ended: "finished", changes: "none" });

      await h.owner.confirm(b.proposal!.id);
      await h.settle();
      const end = await finish(h, team.project);
      assert.deepEqual(deciders(end), ["a:engine", "b:owner", "c:engine"]);
      assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", "confirm-completion"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    }));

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
    await h.owner.confirm(b.proposal!.id);
    await h.settle();
    const end = await finish(h, team.project);
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", "confirm-completion"]);
    assert.deepEqual(deciders(end), ["a:engine", "b:owner", "c:engine"]);
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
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
      await h.owner.confirm(a.proposal!.id);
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
    await h.owner.confirm(a.proposal!.id);
    await h.settle();
    const end = await finish(h, team.project);
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", "set-agent", "confirm-completion"]);
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
  }));

test("Team rehearsal: a worker whose process ends mid-turn goes on once it is opened again, at no step for the owner", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    const { card } = await goalToPlan(h, team);
    const ended = once(h, { session: team.worker, turn: 2, made: 2 }, async () => {
      // The engine's timers go on during a turn. Every 20 seconds it looks at the open turns, and finds this one at work.
      await h.tick();
      throw new AgentGone();
    });
    await approvePlan(h, card);
    assert.equal(ended(), true);
    // The engine was there throughout, so what the cut-off turn changed is measured when it is found interrupted.
    const cut = h.parts.db.prepare("SELECT ended, changes FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(team.worker);
    assert.deepEqual({ ...cut }, { ended: "interrupted", changes: "recorded" });
    assert.equal((await shown(h, team)).work("b").claim?.state, "active");
    h.agents.reopen(team.worker);
    await h.settle();
    assert.equal((await wakes(h, team, team.worker))[2], "work-open answered");
    assert.deepEqual(problems(await finish(h, team.project)), []);
  }));

test("Team rehearsal: a worker whose process ends before the engine saw it at work goes on all the same, and the owner decides on its task", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    const { card } = await goalToPlan(h, team);
    const ended = once(h, { session: team.worker, turn: 2, made: 2 }, () => {
      throw new AgentGone();
    });
    await approvePlan(h, card);
    assert.equal(ended(), true);
    // Nothing says the turn was still open when its first snapshot had been taken: what it changed isn't known.
    const cut = h.parts.db.prepare("SELECT ended, changes FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(team.worker);
    assert.deepEqual({ ...cut }, { ended: "interrupted", changes: "none" });
    assert.equal((await shown(h, team)).work("b").claim?.state, "active");
    h.agents.reopen(team.worker);
    await h.settle();
    assert.equal((await wakes(h, team, team.worker))[2], "work-open answered");
    // Its next turn finishes the task and the reviewer approves it. The engine completes nothing by itself.
    const { run, work } = await shown(h, team);
    const b = work("b");
    assert.deepEqual([run.state, b.status, b.reviews.at(-1)?.verdict, b.needsOwner], ["running", "open", "approved", ["unassessed"]]);
    assert.deepEqual(b.found, [{ reason: "unassessed", why: "not-measured", session: team.worker, files: [] }]);
    assert.deepEqual([work("a").completed?.by, work("c").phase], ["rule", "waiting"]);
    await h.owner.confirm(b.proposal!.id);
    await h.settle();
    assert.deepEqual(deciders(await finish(h, team.project)), ["a:engine", "b:owner", "c:engine"]);
  }));

for (const [name, arrived, dismissed] of [
  ["the session has it", true, false],
  ["it never arrived, and the owner writes to the session", false, false],
  ["it never arrived, and the owner dismisses it", false, true],
] as const)
  test(`Team rehearsal: the engine stops right after a wake-up was sent, and never sends it again (${name})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      const { card } = await goalToPlan(h, team);
      // The engine ends inside the hand-over of the worker's second wake-up, for task b, and never hears how it went.
      const handed: string[] = [];
      h.agents.faults.onDispatch = async (session, message) => {
        if (session !== team.worker || handed.push(message.id) !== 2) return "take";
        await h.stop();
        return arrived ? "take" : "refuse";
      };
      const complaint = console.error;
      console.error = () => {};
      try {
        await approvePlan(h, card);
      } finally {
        console.error = complaint;
      }
      assert.deepEqual([h.running, handed.length], [false, 2]);
      assert.deepEqual(h.agents.queued(), arrived ? [team.worker] : []);

      await h.start();
      assert.deepEqual(await wakes(h, team, team.worker), ["task-offered answered", "task-offered uncertain"]);
      await h.settle();
      if (!arrived) {
        // It stays unsure, as the owner is shown, and nothing is sent again until the owner acts on it.
        assert.deepEqual(await wakes(h, team, team.worker), ["task-offered answered", "task-offered uncertain"]);
        assert.equal(handed.length, 2);
        assert.equal((await shown(h, team)).work("b").offer?.state, "pending");
        const [lost] = (await h.owner.wakes((await shown(h, team)).run.id)).filter((w) => w.state === "uncertain");
        await (dismissed ? h.owner.dismissWake(lost.id) : h.owner.say(team.worker, "Look at your tasks."));
        await h.settle();
      }
      // Dismissed, it stays as it was, and a new one goes for the offer that still stands.
      const [, second, third] = await wakes(h, team, team.worker);
      assert.deepEqual(
        [second, third],
        dismissed ? ["task-offered uncertain", "task-offered answered"] : ["task-offered answered", "changes-requested answered"],
      );
      assert.equal(new Set(handed).size, handed.length, "no message was handed over twice");
      const end = await finish(h, team.project);
      if (arrived) assert.deepEqual(problems(end), []);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
      assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
      assert.deepEqual(verdicts(h), VERDICTS);
    }));

for (const [name, everything] of [
  ["one run", false],
  ["everything", true],
] as const)
  test(`Team rehearsal: paused, nothing is sent; resumed, the run goes on (${name})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { firstContactApproval: false });
      const { run, card } = await goalToPlan(h, team);
      const answers: Array<{ state: string; reason?: string }> = [];
      h.agents.script(team.leader, whenAsked(courier([team.reviewer], answers)));
      // The owner pauses while the worker is in the middle of task a.
      const paused = once(h, { session: team.worker, turn: 1, made: 2 }, () => (everything ? h.owner.pauseAll() : h.owner.pauseRun(run.id)));
      await approvePlan(h, card);
      assert.equal(paused(), true);
      const isPaused = async () => {
        const page = await h.owner.runsPage(team.project);
        return everything ? page.pausedAll.paused : page.runs[0].state === "paused";
      };
      assert.equal(await isPaused(), true);
      // The running turn wasn't touched, and what it recorded counts.
      const at = await shown(h, team);
      assert.equal(at.work("a").proposal?.state, "pending");
      const record = h.parts.db.prepare("SELECT ended, changes FROM turn_records WHERE session = ?").get(team.worker);
      assert.deepEqual({ ...record }, { ended: "finished", changes: "recorded" });
      // The reviewer's wake-up waits, and says why.
      assert.deepEqual(await wakes(h, team, team.reviewer), ["review-ready paused"]);

      // The owner's own message still starts a turn. What that session then sends to another is refused.
      const ask = async () => {
        await h.owner.say(team.leader, "Ask the reviewer to look at its tasks.");
        await h.settle();
        return answers.at(-1)!;
      };
      const refused = everything ? TEAM_REFUSALS.pausedAll : TEAM_REFUSALS.runPaused;
      const first = await ask();
      assert.deepEqual([first.state, first.reason], ["denied", refused]);
      await h.stop();
      await h.start();
      assert.equal(await isPaused(), true, "a restart resumes nothing");
      const second = await ask();
      assert.deepEqual([second.state, second.reason], ["denied", refused]);
      assert.deepEqual(await wakes(h, team, team.reviewer), ["review-ready paused"]);
      assert.equal((await shown(h, team)).run.turnsUsed, at.run.turnsUsed);
      assert.ok(!h.agents.trace.some((t) => t.session === team.reviewer), "nothing reached the reviewer");

      await (everything ? h.owner.resumeAll() : h.owner.resumeRun(run.id));
      await h.settle();
      const end = await finish(h, team.project);
      const [pause, resume] = everything ? ["pause-all", "resume-all"] : ["pause", "resume"];
      assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", pause, "message", "message", resume]);
      assert.deepEqual([end.run?.state, end.run?.reason, end.run?.turnsUsed], ["ended", "completed", end.turnsFromDeliveries]);
      assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
    }));

test("Team rehearsal: at the turn limit nothing more is sent, and a raised limit lets the run finish", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const { run, card } = await goalToPlan(h, team, { turnLimit: 3 });
    const answers: Array<{ state: string; reason?: string }> = [];
    h.agents.script(team.leader, whenAsked(courier([team.worker], answers)));
    // One turn asked for the plan. Two are left: the leader hears of the decision, and the worker does task a.
    await approvePlan(h, card);
    const at = await shown(h, team);
    assert.deepEqual([at.run.state, at.run.turnsUsed, at.run.turnLimit], ["running", 3, 3], "the run doesn't end");
    assert.equal(at.work("a").proposal?.state, "pending");
    assert.deepEqual(await wakes(h, team, team.reviewer), ["review-ready turn-limit"]);
    // The owner's own messages aren't counted or held. What a session sends another is.
    await h.owner.say(team.reviewer, "Look at your tasks.");
    await h.owner.say(team.leader, "Tell the worker to go on.");
    await h.settle();
    assert.deepEqual([answers.at(-1)?.state, answers.at(-1)?.reason], ["denied", TEAM_REFUSALS.turnLimit]);
    const later = await shown(h, team);
    // The reviewer approved task a. Completing it needs no delivery, and neither does offering the next.
    assert.deepEqual([later.run.turnsUsed, later.work("a").completed?.by, later.work("b").phase], [3, "rule", "offered"]);
    assert.deepEqual((await wakes(h, team, team.worker)).at(-1), "task-offered turn-limit");

    await h.owner.limitRun(run.id, 30);
    await h.settle();
    const end = await finish(h, team.project);
    assert.deepEqual([end.run?.state, end.run?.reason, end.run?.turnLimit], ["ended", "completed", 30]);
    assert.equal(end.run?.turnsUsed, end.turnsFromDeliveries);
    assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
  }));

test("Team rehearsal: two sessions blocking each other are shown to the leader and the owner", () =>
  rehearse(async (h) => {
    const second = `${ROUTED.id}:${SECOND}`;
    const team = await setUpTeam(h, {
      firstContactApproval: false,
      worker: { blockedOn: { x: "y" } },
      plan: (goal, s) => sideBySide(goal, s.reviewer, { x: s.worker, y: second }),
    });
    h.agents.open(ROUTED.id, SECOND, { workspace: h.project, title: "Second", script: worker({ blockedOn: { y: "x" } }) });
    await h.tick();
    // The leader writes to the sessions of a loop only when its own view shows one: look at the board just before.
    let board: any;
    const forOwner = async () => (await shown(h, team)).run.work.map((t) => [t.key, t.listed?.reason, t.listed?.last]);
    let listed: unknown;
    const wrote = once(h, { session: team.leader, tool: "send_message" }, async () => {
      board = await h.owner.board();
      listed = await forOwner();
    });
    const { card } = await goalToPlan(h, team);
    const [x, y] = [card.taskIds.x, card.taskIds.y];
    await approvePlan(h, card);
    assert.equal(wrote(), true, "the leader was shown the loop");
    assert.deepEqual(board.waitingLoops, [
      {
        project: team.project,
        sessions: 2,
        steps: [
          { session: team.worker, task: x, waitsOn: y },
          { session: second, task: y, waitsOn: x },
        ],
      },
    ]);
    // Neither task goes on until somebody breaks the loop, so both are the owner's at once.
    assert.deepEqual(listed, [
      ["x", "worker-blocked", "circular"],
      ["y", "worker-blocked", "circular"],
    ]);
    // The loop changed nothing by itself: both claims stood.
    assert.deepEqual(
      (board.tasks as any[]).map((t) => [t.id, t.claim?.progress]).sort(),
      [
        [x, "blocked"],
        [y, "blocked"],
      ].sort(),
    );
    // No wake-up went to the leader for it: it read its tasks because the plan was decided, and its view showed the loop.
    assert.deepEqual(await wakes(h, team, team.leader), ["plan-requested answered", "plan-decided answered"]);
    // Its two messages got both going, and were counted like any delivery. Nothing is left for the owner.
    assert.deepEqual((await h.owner.board()).waitingLoops ?? [], []);
    assert.deepEqual(await forOwner(), [
      ["x", undefined, undefined],
      ["y", undefined, undefined],
    ]);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
  }));

// A worker that can't go on asks its leader, and then the owner. However long it stays blocked, and in whatever words,
// it uses a few turns and no more. One word of the owner's gets it going, and the run ends by itself.
for (const { name, says, answer, turns, told, last } of [
  { name: "and its leader never answers", says: ["No access."], turns: 1, told: [], last: "unanswered" },
  { name: "its leader answers, and it says the same again", says: ["No access.", "  no  ACCESS!"], answer: "Try again.", turns: 2, told: [], last: "answered" },
  {
    name: "its leader answers every time, and it always names another reason",
    says: ["No access.", "No disk.", "No time.", "No idea."],
    answer: "Try again.",
    turns: 3,
    told: ["task-blocked answered"],
    last: "answered",
  },
])
  test(`Team rehearsal: a worker is blocked for good, ${name}: a few turns, and it is the owner's`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { firstContactApproval: false });
      h.agents.script(team.leader, leader({ plan: (goal) => teamPlan(goal, team), answer }));
      let said = 0;
      h.agents.script(
        team.worker,
        stuck(() => says[said++ % says.length]),
      );
      const { card } = await goalToPlan(h, team);
      await approvePlan(h, card);
      const seen = async () => {
        const { run, work } = await shown(h, team);
        const { listed, phase, needsOwner } = work("a");
        return {
          turns: h.agents.trace.filter((t) => t.session === team.worker).length,
          leader: await wakes(h, team, team.leader),
          used: run.turnsUsed,
          a: [listed?.reason, listed?.last, phase, ...needsOwner],
          b: work("b").phase,
        };
      };
      const then = await seen();
      assert.deepEqual(then, {
        turns,
        // It is told of the first blocker in the same turn as that its plan was approved.
        leader: ["plan-requested answered", "plan-decided+task-blocked answered", ...told],
        used: 2 + told.length + turns,
        a: ["worker-blocked", last, "claimed"],
        b: "waiting",
      });
      // Another half hour changes nothing.
      await h.settle({ idleAdvances: 30 });
      assert.deepEqual(await seen(), then);

      h.agents.script(team.worker, worker({ sloppyFirst: ["b"] }));
      await h.owner.say(team.worker, "You have access now.");
      await h.settle({ idleAdvances: 6 });
      const end = await finish(h, team.project);
      assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", "message"]);
      assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    }));

// The owner is asked before two agents first write to each other, as in the product, for a quarter of an hour.
for (const expires of [false, true])
  test(`Team rehearsal: a leader's answer that waits for the owner's approval is no answer to a blocked worker (the owner ${expires ? "never sees it, and writes" : "lets it go"})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      h.agents.script(team.leader, leader({ plan: (goal) => teamPlan(goal, team), answer: "You have access now." }));
      h.agents.script(
        team.worker,
        stuck(() => "No access."),
      );
      const { card } = await goalToPlan(h, team);
      await approvePlan(h, card);
      const held = await h.owner.held();
      assert.equal(held.length, 1, "the leader's answer waits for the owner");
      const waits = async () => {
        const { listed } = (await shown(h, team)).work("a");
        assert.deepEqual([listed?.reason, listed?.last], ["worker-blocked", "unanswered"]);
        assert.equal(h.agents.trace.filter((t) => t.session === team.worker).length, 1, "the worker isn't asked again for an answer it never got");
      };
      await waits();
      if (expires) {
        await h.settle({ idleAdvances: 15 });
        assert.deepEqual(await h.owner.held(), []);
        await waits();
      }

      h.agents.script(team.worker, worker({ sloppyFirst: ["b"] }));
      await (expires ? h.owner.say(team.worker, "You have access now.") : h.owner.approveMessage(held[0]));
      await h.settle({ idleAdvances: 6 });
      const end = await finish(h, team.project);
      assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", expires ? "message" : "approve-message"]);
      assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    }));

/** The session that takes over as leader. */
const NEXT = "eeeeeeee-0000-4000-8000-000000000005";

test("Team rehearsal: a leader replaced halfway leads the rest of the run", () =>
  rehearse(async (h) => {
    // Task c is reported blocked, so the rest of the run needs its leader.
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: ["b"], blockedOn: { c: "a" } } });
    const answers: Array<{ state: string; reason?: string }> = [];
    // The next leader writes to the worker when its own view shows a blocked task.
    const next = h.agents.open(STEADY.id, NEXT, {
      workspace: h.project,
      title: "Next leader",
      script: async (turn) => {
        const { result } = await turn.call("list_tasks");
        if ((result.tasks as any[]).some((t) => t.overseen?.progress === "blocked")) await courier([team.worker], answers)(turn);
      },
    });
    await h.tick();
    const { card } = await goalToPlan(h, team);
    // The owner replaces the leader while task b is being done.
    const replaced = once(h, { session: team.worker, turn: 2, made: 2 }, async () => {
      await h.owner.designate(team.project, next, TEAM_LEADER);
    });
    await approvePlan(h, card);
    assert.equal(replaced(), true);
    const { run } = await shown(h, team);
    assert.deepEqual([run.leaderSession, run.leaderLacks], [next, []]);
    // Its approved plan stands, so nobody is asked for another. The blocked task was the new leader's to hear of.
    const [before, after] = [await wakes(h, team, team.leader), await wakes(h, team, next)];
    assert.ok(![...before.slice(1), ...after].some((w) => w.includes("plan-requested")), "no second plan is asked for");
    assert.ok(!before.some((w) => w.includes("task-blocked")));
    assert.equal(after.filter((w) => w.includes("task-blocked")).length, 1);
    assert.deepEqual(
      answers.map((a) => a.state),
      ["queued"],
    );
    const end = await finish(h, team.project);
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", `designate-${TEAM_LEADER}`]);
    assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
    assert.deepEqual([end.run?.state, end.run?.reason, end.turnsFromOwner], ["ended", "completed", 0]);
  }));

test("Team rehearsal: a leader replaced while its plan waits: the plan is stale, and the next leader is asked for its own", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    // Each session's own view of the run, from its last turn.
    const sees = new Map<string, any>();
    const looks =
      (script: Script): Script =>
      async (turn) => {
        await script(turn);
        sees.set(turn.session.key, (await turn.call("list_tasks")).result.run ?? null);
      };
    const plans = leader({ plan: (goal) => teamPlan(goal, team) });
    h.agents.script(team.leader, looks(plans));
    const next = h.agents.open(STEADY.id, NEXT, { workspace: h.project, title: "Next leader", script: looks(plans) });
    await h.tick();
    const { run, card } = await goalToPlan(h, team);
    assert.deepEqual([sees.get(team.leader)?.id, sees.get(team.leader)?.plan.state], [run.id, "proposed"]);

    const leads = await h.owner.designate(team.project, next, TEAM_LEADER);
    const now = await h.owner.plans(run.id);
    assert.deepEqual([now.needsPlan, now.card, now.plans.map((p) => p.state)], [true, null, ["stale"]]);
    await assert.rejects(h.owner.approvePlan(card.plan), /plan-stale/);
    assert.deepEqual((await h.owner.board()).tasks, [], "nothing was created");

    await h.settle();
    // It is asked once: the request the stale plan left stands, and the run's first one is over.
    assert.deepEqual(await wakes(h, team, next), ["plan-requested answered"]);
    assert.deepEqual([sees.get(next)?.id, sees.get(next)?.designation, sees.get(next)?.plan.state], [run.id, leads, "proposed"]);
    // The first leader is shown no run any more.
    await h.owner.say(team.leader, "Look again.");
    await h.settle();
    assert.equal(sees.get(team.leader), null);

    await approvePlan(h, (await h.owner.plans(run.id)).card!);
    const end = await finish(h, team.project);
    assert.deepEqual([end.run?.state, end.run?.reason, end.tasks.length], ["ended", "completed", 3]);
    assert.deepEqual(end.ownerActions, ["start-run", `designate-${TEAM_LEADER}`, "message", "approve-plan"]);
  }));

// Two sessions of a run share the project's folder. A verdict completes a task and offers the next while the reviewer
// is still in its turn, so the worker could be started beside it. A file the worker's own logged calls don't name (the
// test agents log none) can't then be told from the reviewer's, and its task would need the owner.
for (const [name, long] of [
  ["the next turn waits for it to end", false],
  ["a turn that never seems to end holds it for half an hour at most", true],
] as const)
  test(`Team rehearsal: the reviewer's turn is still open in the folder when the next task is offered: ${name}`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { worker: { sloppyFirst: [] } });
      // The reviewer has something left to do after its verdict.
      h.agents.script(team.reviewer, async (turn) => {
        await reviewer()(turn);
        await turn.call("whoami");
      });
      const { card } = await goalToPlan(h, team);
      const beside: number[] = [];
      const open = once(h, { session: team.reviewer, tool: "whoami" }, async () => {
        await h.tick();
        const { work } = await shown(h, team);
        assert.deepEqual([work("a").completed?.by, work("b").offer?.state], ["rule", "pending"], "the reviewer's turn needn't end for either");
        beside.push(await h.agents.run({ inside: true }));
        // The owner is shown what it waits for.
        const [waiting] = (await h.owner.wakes((await shown(h, team)).run.id)).filter((w) => w.state === "waiting" && w.recipient === team.worker);
        assert.deepEqual([waiting.causes.map((c) => c.reason), waiting.hold, waiting.heldBy], [["task-offered"], "folder-busy", team.reviewer]);
        if (!long) return;
        h.advance(30 * 60_000);
        await h.tick();
        beside.push(await h.agents.run({ inside: true }));
      });
      await approvePlan(h, card);
      assert.equal(open(), true);
      assert.deepEqual(beside, long ? [0, 1] : [0], "turns started beside the reviewer's");
      if (long) {
        // Two turns at once after all: the engine can't say whose the file is, so the owner decides, and is shown it.
        const b = (await shown(h, team)).work("b");
        assert.deepEqual([b.status, b.needsOwner], ["open", ["unassessed"]]);
        assert.deepEqual(b.found, [
          {
            reason: "unassessed",
            why: "shared-folder",
            session: team.worker,
            files: [{ path: workFile(card.taskIds.b), status: "A", concern: null }],
          },
        ]);
        await h.owner.confirm(b.proposal!.id);
        await h.settle();
      }
      const end = await finish(h, team.project);
      assert.deepEqual(deciders(end), ["a:engine", long ? "b:owner" : "b:engine", "c:engine"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
      if (!long) assert.deepEqual(problems(end), []);
    }));

test("Team rehearsal: four independent tasks for one worker that takes one a turn are all done", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, {
      plan: (goal, s) => sideBySide(goal, s.reviewer, Object.fromEntries(["p", "q", "r", "s"].map((key) => [key, s.worker]))),
    });
    const { card } = await goalToPlan(h, team);
    // As many are offered at once as the session has room for, in the plan's order.
    await h.owner.approvePlan(card.plan);
    const { work } = await shown(h, team);
    assert.deepEqual(
      ["p", "q", "r", "s"].map((key) => work(key).phase),
      ["offered", "offered", "offered", "waiting"],
    );
    // One wake-up tells of all three, and it takes one. The rest are raised again as its turns end.
    await h.settle({ idleAdvances: 6 });
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(deciders(end).sort(), ["p:engine", "q:engine", "r:engine", "s:engine"]);
  }));

test("Team rehearsal: a worker refused for writing too often in one minute ends its turn, and still finishes its task", () =>
  rehearse(
    async (h) => {
      const team = await setUpTeam(h);
      const { card } = await goalToPlan(h, team);
      await approvePlan(h, card);
      const refused = h.agents.trace.flatMap((t) => t.calls.map((c) => c.outcome)).filter((o) => o === "not-applied: rate");
      assert.ok(refused.length > 0, "it met the limit");
      assert.deepEqual(problems(await finish(h, team.project)), []);
    },
    // Work that takes no time: one worker's eleventh write comes within a minute of its first.
    { workMs: 0 },
  ));

/** A script that only reads in its first turn. */
const readsFirst = (script: Script): Script => {
  let turns = 0;
  return (turn) => (turns++ ? script(turn) : onlooker(turn));
};

// A leader or a reviewer can see what it is asked for and end its turn without it, as a worker can: the engine went
// away under it, or it just stopped. It is asked once more, and the run goes on with the owner's two steps.
for (const [name, stops] of [
  ["the engine stopped before it could propose", true],
  ["it only read its tasks", false],
] as const)
  test(`Team rehearsal: a leader whose turn ends without the plan it was asked for is asked again (${name})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      if (!stops) h.agents.script(team.leader, readsFirst(leader({ plan: (goal) => teamPlan(goal, team) })));
      const stopped = once(h, { session: team.leader, tool: "propose_plan" }, () => (stops ? h.stop() : undefined));
      const run = await h.owner.startRun(team.project, GOAL, team.leads);
      await h.settle();
      if (stops) {
        assert.deepEqual([stopped(), h.running], [true, false]);
        await h.start();
        assert.equal((await h.owner.plans(run.id)).needsPlan, true);
        await h.settle();
      }
      const { card } = await h.owner.plans(run.id);
      assert.ok(card, "the leader was asked again");
      assert.equal(h.agents.trace.length, 2);
      await approvePlan(h, card);
      assert.deepEqual(problems(await finish(h, team.project)), []);
    }));

for (const [name, made] of [
  ["the engine stopped before it took the review", 1],
  ["the engine stopped before its verdict", 2],
  ["it only read its tasks", null],
] as const)
  test(`Team rehearsal: a reviewer whose turn ends without a verdict is asked again (${name})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { worker: { sloppyFirst: [] } });
      if (made === null) h.agents.script(team.reviewer, readsFirst(reviewer()));
      const { card } = await goalToPlan(h, team);
      const stopped = once(h, { session: team.reviewer, turn: 1, made: made ?? 0 }, () => (made === null ? undefined : h.stop()));
      await approvePlan(h, card);
      assert.equal(stopped(), true);
      if (made !== null) {
        assert.equal(h.running, false);
        await h.start();
        const { reviews, proposal } = (await shown(h, team)).work("a");
        assert.deepEqual([reviews, proposal?.state], [[], "pending"]);
        await h.settle();
      }
      // A reviewer holds no task, so a turn of its that couldn't be measured is nobody's concern.
      assert.deepEqual(problems(await finish(h, team.project)), []);
      assert.deepEqual(verdicts(h), ["a:approved", "b:approved", "c:approved"]);
    }));

// One that never does it isn't asked for ever. The leader is told of another session; of itself only the owner is.
for (const role of ["leader", "worker", "reviewer"] as const)
  test(`Team rehearsal: a ${role} that only ever reads is asked twice, and then it is stalled`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      h.agents.script(team[role], onlooker);
      const run = await h.owner.startRun(team.project, GOAL, team.leads);
      await h.settle();
      if (role !== "leader") await approvePlan(h, (await h.owner.plans(run.id)).card!);
      assert.equal(h.agents.trace.filter((t) => t.session === team[role]).length, 2);
      const told = (await wakes(h, team, team.leader)).filter((w) => w.includes("task-stalled"));
      assert.equal(told.length, role === "leader" ? 0 : 1);
      // The owner is shown who stopped, and at what.
      const after = await shown(h, team);
      assert.equal(after.run.state, "running");
      assert.equal(after.run.planStalled?.session, role === "leader" ? team.leader : undefined);
      if (role === "leader") return;
      const { listed } = after.work("a");
      assert.deepEqual([listed?.reason, listed?.last], ["stalled", role === "worker" ? "task-offered" : "review-ready"]);
    }));
