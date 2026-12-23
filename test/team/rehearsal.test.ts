// Team, milestone M8 (docs/adr/0007-team-coordination-loop.md): the rehearsal. Test agents (test/team/agents.ts) work
// through a real engine (test/team/harness.ts) with no live agent, no provider request and no wall-clock wait.
//
// What passes today: the test agents and the harness themselves; the baseline with Team off, which counts every step
// the owner has to take for three dependent tasks; and Team as far as milestone M5 goes, from the owner's goal to the
// last task completed, with its failure variants. The engine sends no wake-up yet, so there the test starts the turns
// one would (test/team/nudges.ts), counts them, and problems() names them. The whole Team rehearsal, with nothing done
// by the test, is written as the target and marked todo until milestone M6 lands.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TEAM_REFUSALS } from "../../src/team-runs.ts";
import { AgentGone, type Script, type TurnTrace } from "./agents.ts";
import { followBoard, runBaseline, SESSIONS, setUpBaseline } from "./baseline.ts";
import { demoFolder } from "./demo.ts";
import { Harness, REHEARSAL_START, ROUTED, STEADY } from "./harness.ts";
import { FOLDER_BUSY_MS, Nudges } from "./nudges.ts";
import { courier, leader, onlooker, reviewer, workFile, worker } from "./scripts.ts";
import {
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
  type TeamOptions,
  teamPlan,
} from "./team.ts";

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

// ---- Team, as far as the engine goes today (milestones M0 to M5). ----

test("Team: the owner's goal reaches the leader, and one approval of its plan creates three dependent tasks with their named sessions", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    // Nothing wakes a leader yet (milestone M6), so the test starts its turn.
    const nudges = new Nudges(h, team.project);
    const { run, card } = await h.handsOff(() => goalToPlan(h, team, { nudges }));
    assert.equal(run.leaderSession, team.leader);
    // The leader read the run in its own list_tasks and answered with propose_plan, through its relay.
    assert.deepEqual(lines(h.agents.trace), ["test-steady [nudge] list_tasks=answered propose_plan=received -> finished"]);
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

    await h.handsOff(() => approvePlan(h, card));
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
    // The approval offered the one task that is ready, and told nobody: without a wake-up nothing goes on from here.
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
    turnsNudged: 0,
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
      f.turnsNudged = 2;
    }),
    ["the test started 2 of 7 turns in place of wake-ups"],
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

/** A team with the test standing in for its wake-ups. When M6 lands, the runs below drop the nudges. */
async function nudged(h: Harness, options?: TeamOptions): Promise<{ team: Team; nudges: Nudges }> {
  const team = await setUpTeam(h, options);
  return { team, nudges: new Nudges(h, team.project) };
}

/** The verdicts given in a run, in order, by the plan's own names. */
const verdicts = (h: Harness) =>
  (h.parts.db.prepare("SELECT task, state FROM work_reviews ORDER BY verdict_at").all() as Array<{ task: string; state: string }>).map(
    (v) => `${v.task.split("-").at(-1)}:${v.state}`,
  );
/** Task b is sent back once in every rehearsal that doesn't say otherwise. */
const VERDICTS = ["a:approved", "b:changes-requested", "b:approved", "c:approved"];

/** Who decided each completion, in order: the task, and the kind of actor. */
const deciders = (f: Finish) => f.completions.map((c) => `${c.task.split("-").at(-1)}:${c.by}`);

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

test("Team, nudged: one goal and one approval lead to three dependent tasks offered, reviewed and completed by the engine", () =>
  rehearse(async (h) => {
    const { team, nudges } = await nudged(h);
    await h.handsOff(async () => {
      const { card } = await goalToPlan(h, team, { nudges });
      await approvePlan(h, card, nudges);
    });
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), ["the test started 9 of 9 turns in place of wake-ups"], "nothing else is missing");
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan"]);
    assert.equal(end.tasks.length, 3);
    assert.deepEqual(verdicts(h), VERDICTS);
    assert.deepEqual(nudges.reasons, [
      "plan-requested",
      "task-offered",
      "review-ready",
      "task-offered",
      "review-ready",
      "changes-requested",
      "review-ready",
      "task-offered",
      "review-ready",
    ]);
    // The worker's view shows the offer, and accepting it makes the claim at once, under Ask, at routing trust.
    const accepts = "test-routed [nudge] list_tasks=answered claim_task=active report_progress=ok report_progress=ok -> finished";
    assert.equal(lines(h.agents.trace).filter((l) => l === accepts).length, 3);
    const rows = (sql: string) =>
      h.parts.db
        .prepare(sql)
        .all()
        .map((r) => Object.values(r).join(" "));
    assert.deepEqual(rows("SELECT DISTINCT maker, state FROM work_offers"), ["plan accepted"]);
    assert.deepEqual(rows("SELECT DISTINCT basis, state FROM work_claims"), ["plan-offer completed"]);
    // What the engine did by itself, whole: each completion offers the next task in its own moment.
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
  }));

test("Team, nudged: an engine stopped and started again after every step loses nothing and asks the owner for nothing", () =>
  rehearse(async (h) => {
    const { team, nudges } = await nudged(h);
    let restarts = 0;
    const stepwise = async () => {
      do {
        await h.settle();
        await h.stop();
        await h.start();
        restarts++;
      } while (await nudges.give());
    };
    const run = await h.owner.startRun(team.project, GOAL, team.leads);
    await stepwise();
    await h.owner.approvePlan((await h.owner.plans(run.id)).card!.plan);
    await stepwise();
    assert.equal(restarts, 11);
    assert.deepEqual(problems(await finish(h, team.project)), ["the test started 9 of 9 turns in place of wake-ups"]);
    assert.deepEqual(verdicts(h), VERDICTS);
  }));

// The engine can't measure what a turn changed when it wasn't running from that turn's start to its end. So the task
// the turn worked on needs the owner, who is told why. Nothing else does.
for (const [name, back] of [
  ["is away until the turn is over", false],
  ["is back before the turn's next call", true],
] as const)
  test(`Team rehearsal: the engine stops mid-turn and the run goes on after a restart (it ${name})`, () =>
    rehearse(async (h) => {
      const { team, nudges } = await nudged(h);
      const { card } = await goalToPlan(h, team, { nudges });
      // The worker's second turn does task b: the engine stops after it accepted the offer.
      const stopped = once(h, { session: team.worker, turn: 2, made: 2 }, async () => {
        await h.stop();
        if (back) await h.start();
      });
      await approvePlan(h, card, nudges);
      assert.equal(stopped(), true);
      assert.equal(h.running, back);
      if (!back) {
        const cut = h.agents.trace.at(-1)!;
        assert.deepEqual(
          cut.calls.map((c) => c.outcome.split(":")[0]),
          ["answered", "active", "refused", "refused"],
        );
        await h.start();
        // Its claim stands, and its turn ended with it unfinished: it is told once more, and goes on.
        assert.equal((await shown(h, team)).work("b").claim?.state, "active");
        await nudges.settle();
        assert.ok(nudges.reasons.includes("claim-unfinished"));
      }
      const { run, work } = await shown(h, team);
      assert.equal(run.state, "running");
      const b = work("b");
      assert.deepEqual([b.status, b.needsOwner, b.reviews.at(-1)?.verdict], ["open", ["unassessed"], "approved"]);
      assert.deepEqual(b.found, [{ reason: "unassessed", why: "not-measured", session: team.worker, files: [] }]);
      assert.ok(b.can.includes("confirm"));
      assert.deepEqual([work("a").completed?.by, work("c").phase], ["rule", "waiting"]);
      // The turn itself is closed from the agent's own log.
      const records = h.parts.db.prepare("SELECT ended, changes FROM turn_records WHERE session = ? ORDER BY id").all(team.worker);
      assert.deepEqual({ ...records[1] }, { ended: "finished", changes: "none" });

      await h.owner.confirm(b.proposal!.id);
      await nudges.settle();
      const end = await finish(h, team.project);
      assert.deepEqual(deciders(end), ["a:engine", "b:owner", "c:engine"]);
      assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", "confirm-completion"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    }));

test("Team, nudged: a worker whose process ends mid-turn goes on once it is opened again, at no step for the owner", () =>
  rehearse(async (h) => {
    const { team, nudges } = await nudged(h);
    const { card } = await goalToPlan(h, team, { nudges });
    const ended = once(h, { session: team.worker, turn: 2, made: 2 }, () => {
      throw new AgentGone();
    });
    await approvePlan(h, card, nudges);
    assert.equal(ended(), true);
    // The engine was there throughout, so what the cut-off turn changed is measured when it is found interrupted.
    const cut = h.parts.db.prepare("SELECT ended, changes FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(team.worker);
    assert.deepEqual({ ...cut }, { ended: "interrupted", changes: "recorded" });
    assert.equal((await shown(h, team)).work("b").claim?.state, "active");
    assert.ok(!nudges.reasons.includes("claim-unfinished"), "a closed session isn't nudged");
    h.agents.reopen(team.worker);
    await nudges.settle();
    assert.ok(nudges.reasons.includes("claim-unfinished"));
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), [`the test started ${end.turns} of ${end.turns} turns in place of wake-ups`]);
  }));

test("Team rehearsal: the engine stops right after a wake-up was sent, and never sends it again", {
  todo: "waits for M6 (a wake-up left in the middle of its send is recorded as uncertain at the next start)",
});

for (const [name, everything] of [
  ["one run", false],
  ["everything", true],
] as const)
  test(`Team rehearsal: paused, nothing is sent; resumed, the run goes on (${name})`, () =>
    rehearse(async (h) => {
      const { team, nudges } = await nudged(h, { messaging: true });
      const { run, card } = await goalToPlan(h, team, { nudges });
      // The owner pauses while the worker is in the middle of task a.
      const paused = once(h, { session: team.worker, turn: 1, made: 2 }, () => (everything ? h.owner.pauseAll() : h.owner.pauseRun(run.id)));
      await approvePlan(h, card, nudges);
      assert.equal(paused(), true);
      const isPaused = async () => {
        const page = await h.owner.runsPage(team.project);
        return everything ? page.pausedAll.paused : page.runs[0].state === "paused";
      };
      assert.equal(await isPaused(), true);
      // The running turn wasn't touched, and what it recorded counts.
      const { work } = await shown(h, team);
      assert.equal(work("a").proposal?.state, "pending");
      const record = h.parts.db.prepare("SELECT ended, changes FROM turn_records WHERE session = ?").get(team.worker);
      assert.deepEqual({ ...record }, { ended: "finished", changes: "recorded" });

      // The owner's own message still starts a turn. What that session then sends to another is refused.
      const answers: Array<{ state: string; reason?: string }> = [];
      h.agents.script(team.leader, courier([team.reviewer], answers));
      const ask = async () => {
        await h.owner.say(team.leader, "Ask the reviewer to look at its tasks.");
        await nudges.settle();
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
      assert.equal((await shown(h, team)).run.turnsUsed, 0);
      assert.ok(!h.agents.trace.some((t) => t.session === team.reviewer), "nothing reached the reviewer");

      await (everything ? h.owner.resumeAll() : h.owner.resumeRun(run.id));
      assert.equal((await ask()).state, "queued");
      const end = await finish(h, team.project);
      assert.deepEqual([end.run?.state, end.run?.reason, end.run?.turnsUsed], ["ended", "completed", 1], "the one delivery was counted");
      assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
      assert.deepEqual([end.turnsFromOwner, end.turnsFromDeliveries], [3, 1]);
    }));

test("Team rehearsal: at the turn limit deliveries are refused, and a raised limit lets the run finish", () =>
  rehearse(async (h) => {
    const { team, nudges } = await nudged(h, { messaging: true });
    const { run, card } = await goalToPlan(h, team, { nudges, turnLimit: 2 });
    // The owner approves, and has the leader tell the others: two messages are the whole limit.
    const answers: Array<{ state: string; reason?: string }> = [];
    h.agents.script(team.leader, courier([team.worker, team.reviewer, team.worker], answers));
    await h.owner.approvePlan(card.plan);
    await h.owner.say(team.leader, "Tell the others to start.");
    await nudges.settle();
    assert.deepEqual(
      answers.map((a) => a.state),
      ["queued", "queued", "denied"],
    );
    assert.equal(answers[2].reason, TEAM_REFUSALS.turnLimit);
    const at = await shown(h, team);
    assert.deepEqual([at.run.state, at.run.turnsUsed, at.run.turnLimit], ["running", 2, 2], "the run doesn't end");
    // Those two turns did task a. Completing it needs no delivery, and neither does offering the next.
    assert.deepEqual([at.work("a").completed?.by, at.work("b").phase], ["rule", "offered"]);
    const turns = h.agents.trace.length;
    // The owner's own message isn't counted or held.
    await h.owner.say(team.worker, "Go on.");
    await nudges.settle();
    const later = await shown(h, team);
    assert.deepEqual([h.agents.trace.length, later.run.turnsUsed, later.work("b").proposal?.state], [turns + 1, 2, "pending"]);

    await h.owner.limitRun(run.id, 30);
    await nudges.settle();
    const end = await finish(h, team.project);
    assert.deepEqual([end.run?.state, end.run?.reason, end.run?.turnsUsed, end.run?.turnLimit], ["ended", "completed", 2, 30]);
    assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
  }));

/** A second worker, for plans that name two. */
const SECOND = "dddddddd-0000-4000-8000-000000000004";

test("Team rehearsal: two sessions blocking each other are shown to the leader and the owner", () =>
  rehearse(async (h) => {
    const second = `${ROUTED.id}:${SECOND}`;
    const { team, nudges } = await nudged(h, {
      messaging: true,
      worker: { blockedOn: { x: "y" } },
      plan: (goal, s) => sideBySide(goal, s.reviewer, { x: s.worker, y: second }),
    });
    h.agents.open(ROUTED.id, SECOND, { workspace: h.project, title: "Second", script: worker({ blockedOn: { y: "x" } }) });
    await h.tick();
    // The leader writes to the sessions of a loop only when its own view shows one: look at the board just before.
    let board: any;
    const wrote = once(h, { session: team.leader, tool: "send_message" }, async () => {
      board = await h.owner.board();
    });
    const { card } = await goalToPlan(h, team, { nudges });
    const [x, y] = [card.taskIds.x, card.taskIds.y];
    await approvePlan(h, card, nudges);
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
    // The loop changed nothing by itself: both claims stood, and nothing went to the owner.
    assert.deepEqual(
      (board.tasks as any[]).map((t) => [t.id, t.claim?.progress]).sort(),
      [
        [x, "blocked"],
        [y, "blocked"],
      ].sort(),
    );
    // Its two messages were counted, and got both going.
    assert.deepEqual((await h.owner.board()).waitingLoops ?? [], []);
    const end = await finish(h, team.project);
    assert.deepEqual([end.run?.turnsUsed, end.turnsFromDeliveries], [2, 2]);
    assert.deepEqual(problems(end), [`the test started ${end.turnsNudged} of ${end.turns} turns in place of wake-ups`]);
    assert.ok(nudges.reasons.includes("task-blocked+task-blocked"));
  }));

/** The session that takes over as leader. */
const NEXT = "eeeeeeee-0000-4000-8000-000000000005";

test("Team rehearsal: a leader replaced halfway leads the rest of the run", () =>
  rehearse(async (h) => {
    // Task c is reported blocked, so the rest of the run needs its leader.
    const { team, nudges } = await nudged(h, { messaging: true, worker: { sloppyFirst: ["b"], blockedOn: { c: "a" } } });
    const answers: Array<{ state: string; reason?: string }> = [];
    const next = h.agents.open(STEADY.id, NEXT, { workspace: h.project, title: "Next leader", script: courier([team.worker], answers) });
    await h.tick();
    const { card } = await goalToPlan(h, team, { nudges });
    // The owner replaces the leader while task b is being done.
    const replaced = once(h, { session: team.worker, turn: 2, made: 2 }, async () => {
      await h.owner.designate(team.project, next, TEAM_LEADER);
    });
    await approvePlan(h, card, nudges);
    assert.equal(replaced(), true);
    const { run } = await shown(h, team);
    assert.deepEqual([run.leaderSession, run.leaderLacks], [next, []]);
    // Its approved plan stands, so nobody is asked for another. The blocked task was the new leader's to hear of.
    assert.deepEqual(
      nudges.given.filter((n) => n.session === team.leader || n.session === next).map((n) => [n.session, n.causes.map((c) => c.reason)]),
      [
        [team.leader, ["plan-requested"]],
        [next, ["task-blocked"]],
      ],
    );
    assert.deepEqual(
      answers.map((a) => a.state),
      ["queued"],
    );
    const end = await finish(h, team.project);
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", `designate-${TEAM_LEADER}`]);
    assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
    assert.deepEqual([end.run?.state, end.run?.reason, end.turnsFromOwner], ["ended", "completed", 0]);
  }));

test("Team, nudged: a leader replaced while its plan waits: the plan is stale, and the next leader is asked for its own", () =>
  rehearse(async (h) => {
    const { team, nudges } = await nudged(h);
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
    const { run, card } = await goalToPlan(h, team, { nudges });
    assert.deepEqual([sees.get(team.leader)?.id, sees.get(team.leader)?.plan.state], [run.id, "proposed"]);

    const leads = await h.owner.designate(team.project, next, TEAM_LEADER);
    const now = await h.owner.plans(run.id);
    assert.deepEqual([now.needsPlan, now.card, now.plans.map((p) => p.state)], [true, null, ["stale"]]);
    await assert.rejects(h.owner.approvePlan(card.plan), /plan-stale/);
    assert.deepEqual((await h.owner.board()).tasks, [], "nothing was created");

    await nudges.settle();
    assert.deepEqual([sees.get(next)?.id, sees.get(next)?.designation, sees.get(next)?.plan.state], [run.id, leads, "proposed"]);
    // The first leader is shown no run any more.
    await h.owner.say(team.leader, "Look again.");
    await nudges.settle();
    assert.equal(sees.get(team.leader), null);

    await approvePlan(h, (await h.owner.plans(run.id)).card!, nudges);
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
  test(`Team, nudged: the reviewer's turn is still open in the folder when the next task is offered: ${name}`, () =>
    rehearse(async (h) => {
      const { team, nudges } = await nudged(h, { worker: { sloppyFirst: [] } });
      // The reviewer has something left to do after its verdict.
      h.agents.script(team.reviewer, async (turn) => {
        await reviewer()(turn);
        await turn.call("whoami");
      });
      const { card } = await goalToPlan(h, team, { nudges });
      const open = once(h, { session: team.reviewer, tool: "whoami" }, async () => {
        await h.tick();
        const { work } = await shown(h, team);
        assert.deepEqual([work("a").completed?.by, work("b").offer?.state], ["rule", "pending"], "the reviewer's turn needn't end for either");
        assert.equal(await nudges.give(), 0);
        assert.deepEqual(nudges.waited, [team.worker]);
        if (!long) return;
        h.advance(FOLDER_BUSY_MS);
        assert.equal(await nudges.give(), 1);
        assert.equal(await h.agents.run({ inside: true }), 1);
      });
      await approvePlan(h, card, nudges);
      assert.equal(open(), true);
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
        await nudges.settle();
      }
      const end = await finish(h, team.project);
      assert.deepEqual(deciders(end), ["a:engine", long ? "b:owner" : "b:engine", "c:engine"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
      if (!long) assert.deepEqual(problems(end), [`the test started ${end.turns} of ${end.turns} turns in place of wake-ups`]);
    }));

test("Team, nudged: four independent tasks for one worker that takes one a turn are all done", () =>
  rehearse(async (h) => {
    const { team, nudges } = await nudged(h, {
      plan: (goal, s) => sideBySide(goal, s.reviewer, Object.fromEntries(["p", "q", "r", "s"].map((key) => [key, s.worker]))),
    });
    const { card } = await goalToPlan(h, team, { nudges });
    // As many are offered at once as the session has room for, in the plan's order.
    await h.owner.approvePlan(card.plan);
    const { work } = await shown(h, team);
    assert.deepEqual(
      ["p", "q", "r", "s"].map((key) => work(key).phase),
      ["offered", "offered", "offered", "waiting"],
    );
    await nudges.settle();
    // It saw three offers and took one. The rest are raised again as its turns end, each of which got something done.
    assert.equal(nudges.reasons[1], "task-offered+task-offered+task-offered");
    assert.deepEqual(nudges.stalled, []);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), [`the test started ${end.turns} of ${end.turns} turns in place of wake-ups`]);
    assert.deepEqual(deciders(end), ["p:engine", "q:engine", "r:engine", "s:engine"]);
  }));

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
  test(`Team, nudged: a leader whose turn ends without the plan it was asked for is asked again (${name})`, () =>
    rehearse(async (h) => {
      const { team, nudges } = await nudged(h);
      const plans = leader({ plan: (goal) => teamPlan(goal, team) });
      if (!stops) h.agents.script(team.leader, readsFirst(plans));
      const stopped = once(h, { session: team.leader, tool: "propose_plan" }, () => (stops ? h.stop() : undefined));
      const run = await h.owner.startRun(team.project, GOAL, team.leads);
      await nudges.settle();
      assert.equal(stopped(), true);
      if (stops) {
        assert.equal(h.running, false);
        await h.start();
        assert.equal((await h.owner.plans(run.id)).needsPlan, true);
        await nudges.settle();
      }
      assert.deepEqual(nudges.reasons, ["plan-requested", "plan-requested"]);
      await approvePlan(h, (await h.owner.plans(run.id)).card!, nudges);
      const end = await finish(h, team.project);
      assert.deepEqual(problems(end), [`the test started ${end.turns} of ${end.turns} turns in place of wake-ups`]);
    }));

for (const [name, made] of [
  ["the engine stopped before it took the review", 1],
  ["the engine stopped before its verdict", 2],
  ["it only read its tasks", null],
] as const)
  test(`Team, nudged: a reviewer whose turn ends without a verdict is asked again (${name})`, () =>
    rehearse(async (h) => {
      const { team, nudges } = await nudged(h, { worker: { sloppyFirst: [] } });
      if (made === null) h.agents.script(team.reviewer, readsFirst(reviewer()));
      const { card } = await goalToPlan(h, team, { nudges });
      const stopped = once(h, { session: team.reviewer, turn: 1, made: made ?? 0 }, () => (made === null ? undefined : h.stop()));
      await approvePlan(h, card, nudges);
      assert.equal(stopped(), true);
      if (made !== null) {
        assert.equal(h.running, false);
        await h.start();
        const { reviews, proposal } = (await shown(h, team)).work("a");
        assert.deepEqual([reviews, proposal?.state], [[], "pending"]);
        await nudges.settle();
      }
      assert.deepEqual(nudges.reasons.slice(0, 5), ["plan-requested", "task-offered", "review-ready", "review-ready", "task-offered"]);
      // A reviewer holds no task, so a turn of its that couldn't be measured is nobody's concern.
      const end = await finish(h, team.project);
      assert.deepEqual(problems(end), [`the test started ${end.turns} of ${end.turns} turns in place of wake-ups`]);
      assert.deepEqual(verdicts(h), ["a:approved", "b:approved", "c:approved"]);
    }));

// One that never does it isn't asked for ever. The leader is told of another session; of itself only the owner is.
for (const role of ["leader", "worker", "reviewer"] as const)
  test(`Team, nudged: a ${role} that only ever reads is asked twice, and then it is stalled`, () =>
    rehearse(async (h) => {
      const { team, nudges } = await nudged(h);
      h.agents.script(team[role], onlooker);
      const run = await h.owner.startRun(team.project, GOAL, team.leads);
      await nudges.settle();
      if (role !== "leader") await approvePlan(h, (await h.owner.plans(run.id)).card!, nudges);
      const given = nudges.given.map((n) => [n.session, n.causes.map((c) => c.reason)]);
      const asked = [team.leader, ["plan-requested"]];
      const offered = [team.worker, ["task-offered"]];
      const review = [team.reviewer, ["review-ready"]];
      const told = [team.leader, ["task-stalled"]];
      assert.deepEqual(given, { leader: [asked, asked], worker: [asked, offered, offered, told], reviewer: [asked, offered, review, review, told] }[role]);
      assert.deepEqual(
        nudges.stalled.map((s) => s.reason),
        [{ leader: "plan-requested", worker: "task-offered", reviewer: "review-ready" }[role]],
      );
      assert.equal(await nudges.give(), 0);
      assert.equal((await shown(h, team)).run.state, "running");
    }));

// ---- The target: the same run with nothing done by the test. ----

test(
  "Team rehearsal: one goal and one approval lead to three dependent tasks implemented, reviewed and completed",
  {
    todo: "waits for M6 (the goal, an offer, a proposal to review and changes requested each wake their session); with the test starting those turns it passes today",
  },
  () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      await h.handsOff(async () => {
        const { card } = await goalToPlan(h, team);
        await approvePlan(h, card);
      });
      const end = await finish(h, team.project);
      assert.deepEqual(problems(end), []);
      assert.equal(end.tasks.length, 3);
      // Task b really was sent back once: its reviewer asked for changes before it approved.
      assert.deepEqual(verdicts(h), VERDICTS);
      // Every turn was started by a delivery the engine made, and none was left waiting or unsure.
      assert.ok(h.agents.trace.every((t) => t.woken.every((via) => via === "delivery") && t.ended === "finished"));
      const states = h.parts.db.prepare("SELECT DISTINCT state FROM agent_messages").all() as Array<{ state: string }>;
      assert.deepEqual(
        states.map((m) => m.state),
        ["observed"],
      );
    }),
);
