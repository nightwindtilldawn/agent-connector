// Team, milestone M8 (docs/adr/0007-team-coordination-loop.md): the rehearsal. Test agents (test/team/agents.ts) work
// through a real engine (test/team/harness.ts) with no live agent, no provider request and no wall-clock wait.
//
// What passes today: the test agents and the harness themselves; the baseline with Team off, which counts every step
// the owner has to take for three dependent tasks; and Team as far as milestone M4 goes, from the owner's goal to the
// tasks of an approved plan. The whole Team rehearsal is written as the target and marked todo until milestones M5
// and M6 land; its failure variants are listed the same way.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentGone, type Script, type TurnTrace } from "./agents.ts";
import { followBoard, runBaseline, SESSIONS, setUpBaseline } from "./baseline.ts";
import { demoFolder } from "./demo.ts";
import { Harness, REHEARSAL_START, ROUTED, STEADY } from "./harness.ts";
import { workFile } from "./scripts.ts";
import { approvePlan, type Finish, finish, GOAL, goalToPlan, problems, setUpTeam } from "./team.ts";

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

// ---- Team, as far as the engine goes today (milestones M0 to M4). ----

test("Team: the owner's goal reaches the leader, and one approval of its plan creates three dependent tasks with their named sessions", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    // Nothing wakes a leader yet (milestone M6), so the owner writes to it: a third step the finished feature hasn't.
    const { run, card } = await h.handsOff(() => goalToPlan(h, team, { ownerWakesLeader: true }));
    assert.equal(run.leaderSession, team.leader);
    // The leader read the run in its own list_tasks and answered with propose_plan, through its relay.
    assert.deepEqual(lines(h.agents.trace), ["test-steady [owner] list_tasks=answered propose_plan=received -> finished"]);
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
    assert.deepEqual(h.owner.runActions, ["start-run", "message", "approve-plan"]);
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
    ["7 turns ran by themselves and 6 were counted"],
  );
});

// ---- The target. Each is turned on as its milestone lands: the todo mark is then removed, never the test. ----

test(
  "Team rehearsal: one goal and one approval lead to three dependent tasks implemented, reviewed and completed",
  {
    todo: "waits for M6 (the goal, an offer, a completion to review and changes requested each wake their session) and M5 (each task is offered to its named worker when Ready, and a counting approval completes it)",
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
      const { db } = h.parts;
      const verdicts = db.prepare("SELECT task, state FROM work_reviews ORDER BY verdict_at").all() as Array<{ task: string; state: string }>;
      assert.deepEqual(
        verdicts.map((v) => `${v.task.split("-").at(-1)}:${v.state}`),
        ["a:approved", "b:changes-requested", "b:approved", "c:approved"],
      );
      // Every turn was started by a delivery the engine made, and none was left waiting or unsure.
      assert.ok(h.agents.trace.every((t) => t.woken.every((via) => via === "delivery") && t.ended === "finished"));
      const states = db.prepare("SELECT DISTINCT state FROM agent_messages").all() as Array<{ state: string }>;
      assert.deepEqual(
        states.map((m) => m.state),
        ["observed"],
      );
    }),
);

test("Team rehearsal: the engine stops mid-turn and the run goes on after a restart", {
  todo: "waits for M5 (the worker's turn to stop in comes from a plan's offer) and M6 (after the restart something has to wake the worker again)",
});
test("Team rehearsal: the engine stops right after a wake-up was sent, and never sends it again", {
  todo: "waits for M6 (a wake-up left in the middle of its send is recorded as uncertain at the next start)",
});
test("Team rehearsal: paused, nothing is sent; resumed, the run goes on", {
  todo: "waits for M6 (the pause itself is built, and there is no wake-up yet for it to hold)",
});
test("Team rehearsal: at the turn limit wake-ups wait, and a raised limit lets the run finish", {
  todo: "waits for M6 (the limit itself is built, and only wake-ups use a run's turns here) and M5 (for the run to finish)",
});
test("Team rehearsal: two sessions blocking each other are shown to the leader and the owner", {
  todo: "waits for M5 (two workers hold two of a plan's tasks through its offers) and M6 (a report of being blocked wakes the leader); the loop itself is found and shown today",
});
test("Team rehearsal: a leader replaced halfway leads the rest of the run", {
  todo: "waits for M5 (there is a rest of the run once tasks are offered and completed) and M6 (the new leader is woken for what is left)",
});
