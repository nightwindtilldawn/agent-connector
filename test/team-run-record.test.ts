// What the owner's routes say of a run beside its present state (docs/team.md, "Routes"): which part of the project it
// is led for, who led it and when, how its sessions' last turns ended, and Pause all on its own. And that appointing a
// session to lead a run is one decision: made whole, or not at all.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { planTask, ROLE, teamWorld } from "./team-page-world.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-record-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

type Json = Record<string, any>;
const wait = () => new Promise((done) => setTimeout(done, 5));

async function open(name: string) {
  const port = await freePort();
  const world = teamWorld(join(root, name), { port, webDir: "ac-team-no-web", workbenchKey: WORKBENCH_KEY, instance: WORKBENCH_INSTANCE });
  await world.ready();
  world.claims.setSettings(world.project, { mode: "allow", team: "ask" });
  const base = `http://127.0.0.1:${port}/api/v1/working-state`;
  const read = async (path: string): Promise<Json> => (await fetch(`${base}/${path}`, wb())).json() as Promise<Json>;
  const send = async (path: string, body: unknown) => {
    const answer = await fetch(`${base}/${path}`, wb({ method: "POST", headers: { origin: `http://127.0.0.1:${port}` }, body: JSON.stringify(body) }));
    return { status: answer.status, body: (await answer.json()) as Json };
  };
  const runs = async (): Promise<Json[]> => (await read(`runs?project=${encodeURIComponent(world.project)}`)).runs;
  const live = () => world.claims.board().designations.filter((d) => d.state === "live");
  return { world, read, send, runs, live };
}

test("the runs route says which part of the project a run is led for, also once nobody leads it", async () => {
  const { world, runs } = await open("scope");
  try {
    const lane = world.stream("Login fixes");
    const scoped = await world.scoped("lead", ROLE.lead, lane);
    const run = world.runs.start(world.project, { goal: "Tidy the lane.", leader: scoped });
    assert.deepEqual([(await runs())[0].leaderScope, (await runs())[0].leader], [lane, scoped]);
    await world.unscoped(scoped, lane);
    assert.deepEqual([(await runs())[0].leaderScope, (await runs())[0].leader], [lane, null]);
    world.runs.stop(run.id);
    const { designation } = await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    world.runs.start(world.project, { goal: "Everything.", leader: designation });
    assert.equal((await runs()).find((r) => r.state !== "ended")!.leaderScope, null, "the whole project");
  } finally {
    await world.stop();
  }
});

test("appointing a session to lead a run is one decision: when the run can't take it, nobody is appointed and nobody is replaced", async () => {
  const { world, runs, send, live } = await open("one-decision");
  try {
    const now = async () => (await runs()).find((r) => r.state !== "ended")!;
    const lane = world.stream("Login fixes");
    const { designation: owner } = await world.claims.designate(world.project, world.keyOf("docs"), ROLE.lead);
    const scoped = await world.scoped("lead", ROLE.lead, lane);
    const run = world.runs.start(world.project, { goal: "Tidy the lane.", leader: scoped });
    await world.unscoped(scoped, lane);
    const appoint = (session: string, to: unknown) => send("designations", { action: "designate", project: world.project, session, role: ROLE.lead, run: to });
    // The project's own leader would be replaced, and the run is led for one workstream, so it can't take the new one.
    const refused = await appoint(world.keyOf("auth"), run.id);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /same part of the project/);
    assert.deepEqual(
      live().map((d) => [d.id, d.session]),
      [[owner, world.keyOf("docs")]],
      "the project's leader is still its leader",
    );
    assert.equal((await now()).leader, null);

    // A run of the whole project that lost its leader takes it, in the same decision; and so it does when replaced.
    world.runs.stop(run.id);
    const next = world.runs.start(world.project, { goal: "Everything.", leader: owner });
    world.claims.removeDesignation(owner);
    const made = await appoint(world.keyOf("auth"), next.id);
    assert.equal(made.status, 200);
    assert.deepEqual([(await now()).leader, (await now()).leaderSession], [made.body.result.designation, world.keyOf("auth")]);
    const replaced = await appoint(world.keyOf("lead"), next.id);
    assert.deepEqual([replaced.status, (await now()).leaderSession], [200, world.keyOf("lead")]);
    assert.equal(world.runs.events(next.id).filter((e) => e.action === "set-leader").length, 2, "each change is told once");

    // An ended run, or one that doesn't exist, takes nobody: the session isn't appointed either.
    world.runs.stop(next.id);
    for (const to of [next.id, "no-such-run", 7, null]) assert.equal((await appoint(world.keyOf("docs"), to)).status, 409, String(to));
    assert.deepEqual(
      live().map((d) => d.session),
      [world.keyOf("lead")],
    );
  } finally {
    await world.stop();
  }
});

test("a run says who led it and when, from its own history: a replacement, a time without a leader, and its end", async () => {
  const { world, runs } = await open("leaders");
  try {
    const { designation: first } = await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    const run = world.runs.start(world.project, { goal: "Everything.", leader: first });
    assert.deepEqual((await runs())[0].leaders, [{ designation: first, session: world.keyOf("lead"), from: run.startedAt, until: null }]);
    await wait();
    const { designation: second } = await world.claims.designate(world.project, world.keyOf("auth"), ROLE.lead);
    await wait();
    world.claims.removeDesignation(second);
    await wait();
    const { designation: third } = await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    world.runs.setLeader(run.id, third);
    await wait();
    const ended = world.runs.stop(run.id);
    await wait();
    // What becomes of the designation after the run ended is no part of the run.
    world.claims.removeDesignation(third);
    const led = (await runs())[0].leaders as Array<{ designation: string; session: string; from: number; until: number }>;
    assert.deepEqual(
      led.map((l) => [l.designation, l.session]),
      [
        [first, world.keyOf("lead")],
        [second, world.keyOf("auth")],
        [third, world.keyOf("lead")],
      ],
    );
    assert.equal(led[0].until, led[1].from, "replaced: one follows the other");
    assert.ok(led[1].until > led[1].from && led[1].until < led[2].from, "removed: nobody led it for a while");
    assert.equal(led[2].until, ended.endedAt);
    // A designation that ended long ago is no longer kept: its time in the run still is, without a name.
    world.db.exec("PRAGMA foreign_keys = OFF");
    world.db.prepare("DELETE FROM work_designations WHERE id = ?").run(second);
    const kept = (await runs())[0].leaders as Json[];
    assert.deepEqual([kept[1].designation, kept[1].session, kept[1].from, kept[1].until], [second, null, led[1].from, led[2].from]);
  } finally {
    await world.stop();
  }
});

test("the owner changes a workstream's purpose and whether agents see it one at a time: neither carries the other", async () => {
  const { world, read, send } = await open("fields");
  try {
    const lane = world.stream("Login fixes");
    const describe = (change: Json) => send("plans", { action: "describe-workstream", workstream: lane, ...change });
    const now = async () => {
      const { workstreams } = await read(`plans?project=${encodeURIComponent(world.project)}`);
      return [workstreams[0].purpose, workstreams[0].hiddenFromAgents];
    };
    await describe({ purpose: "Sign-in" });
    await describe({ hideFromAgents: true });
    assert.deepEqual(await now(), ["Sign-in", true]);
    await describe({ purpose: "Sign-in and reset" });
    assert.deepEqual(await now(), ["Sign-in and reset", true], "still hidden");
  } finally {
    await world.stop();
  }
});

test("Pause all can be read, and lifted, with Team off in every project", async () => {
  const { world, read, send } = await open("pause");
  try {
    assert.equal((await read("runs/pause")).paused, false);
    await send("runs", { action: "pause-all" });
    world.claims.setSettings(world.project, { team: "off" });
    const paused = await read("runs/pause");
    assert.deepEqual([paused.paused, typeof paused.at], [true, "number"]);
    assert.equal((await send("runs", { action: "resume-all" })).status, 200);
    assert.equal((await read("runs/pause")).paused, false);
  } finally {
    await world.stop();
  }
});

test("a turn that runs on while its run and everything are paused can still be stopped, where its agent supports it", async () => {
  const { world, send } = await open("pause-stop");
  try {
    const { designation } = await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    const run = world.runs.start(world.project, { goal: "Everything.", leader: designation });
    world.inTurn("auth", true);
    await world.turn("auth", Date.now(), null);
    assert.equal((await send("runs", { action: "pause", run: run.id })).status, 200);
    assert.equal((await send("runs", { action: "pause-all" })).status, 200);
    assert.deepEqual([world.runs.run(run.id)?.state, world.runs.pausedAll().paused], ["paused", true]);
    assert.deepEqual(world.stopped, [], "pausing stops no turn");
    const api = world.http.address() as { port: number };
    const at = (path: string) => `http://127.0.0.1:${api.port}/api/${path}`;
    const stop = (p: "auth" | "lead") =>
      fetch(at(`v1/sessions/${encodeURIComponent(world.keyOf(p))}/stop`), wb({ method: "POST", headers: { origin: `http://127.0.0.1:${api.port}` } }));
    // The workbench offers it, and asking for it reaches the agent.
    const listed = (await (await fetch(at("sessions"), wb())).json()) as Json[];
    assert.equal(listed.find((s) => s.key === world.keyOf("auth"))?.canStop, true);
    assert.deepEqual([(await stop("auth")).status, world.stopped], [200, ["auth"]]);
    assert.equal((await stop("lead")).status, 400, "an agent that can't be stopped from here");
  } finally {
    await world.stop();
  }
});

test("a run carries the last turn of each of its sessions while it is open, and every turn of them that didn't finish, also once it has ended", async () => {
  const { world, runs } = await open("turns");
  try {
    const { designation } = await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    await world.turn("docs", Date.now() - 60_000, "error");
    // It ended before the run began, not in the same millisecond.
    await new Promise((done) => setTimeout(done, 5));
    const run = world.runs.start(world.project, { goal: "Everything.", leader: designation });
    await world.propose("lead", {
      workstream: { create: { name: "Login fixes", purpose: "" } },
      tasks: [planTask("reset", "Fix the reset email", { agent: world.keyOf("auth"), reviewer: world.keyOf("docs") })],
    });
    const waiting = world.plans.waitingFor(run.id)!;
    world.plans.approve(waiting.id, waiting.revision);
    const later = run.startedAt + 1;
    await world.turn("auth", later, "finished");
    await world.turn("auth", later + 1, "interrupted");
    await world.turn("lead", later, null);
    // Not one of the run's sessions. And one whose last turn ended before the run began says nothing of the run.
    await world.turn("mobile", later, "interrupted");
    const last = async () => ((await runs())[0].turns as Array<{ session: string; ended: string | null }>).map((t) => [t.session, t.ended]).sort();
    assert.deepEqual(
      await last(),
      [
        [world.keyOf("lead"), null],
        [world.keyOf("auth"), "interrupted"],
      ].sort(),
    );
    /** The turns that didn't finish, newest first, and how many more there are. */
    const unfinished = async () => {
      const { turns, more } = (await runs())[0].unfinished as { turns: Array<{ session: string; ended: string }>; more: number };
      return [turns.map((t) => [t.session, t.ended]), more];
    };
    // Not the one before the run, and not that of a session outside it.
    assert.deepEqual(await unfinished(), [[[world.keyOf("auth"), "interrupted"]], 0]);
    // The next good turn is the last one, and doesn't take the earlier one away.
    await world.turn("auth", later + 2, "finished");
    assert.ok((await last()).some(([session, ended]) => session === world.keyOf("auth") && ended === "finished"));
    await world.turn("docs", later + 3, "unknown");
    assert.deepEqual(await unfinished(), [
      [
        [world.keyOf("docs"), "unknown"],
        [world.keyOf("auth"), "interrupted"],
      ],
      0,
    ]);
    // A session that holds one of the run's tasks is one of its sessions, whoever the plan named.
    const task = world.runs.tasks(run.id)[0].task;
    world.runs.setAgent(task, null);
    await world.claim("mobile", task);
    assert.deepEqual(
      await last(),
      [
        [world.keyOf("lead"), null],
        [world.keyOf("docs"), "unknown"],
        [world.keyOf("mobile"), "interrupted"],
      ].sort(),
    );
    // Whoever was in the run stays in this list: the worker the owner replaced, and the one that took the task.
    const all = [
      [world.keyOf("docs"), "unknown"],
      [world.keyOf("auth"), "interrupted"],
      [world.keyOf("mobile"), "interrupted"],
    ];
    assert.deepEqual(await unfinished(), [all, 0]);
    world.runs.stop(run.id);
    assert.deepEqual([(await runs())[0].turns, await unfinished()], [[], [all, 0]], "an ended run keeps them");
    await wait();
    await world.turn("auth", Date.now(), "error");
    assert.deepEqual(await unfinished(), [all, 0], "what came after the run isn't its own");
    // Bounded: the newest are listed, and the rest are counted.
    const insert = world.db.prepare(
      "INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by, changes, turn_id) VALUES (?, ?, ?, 'usage-limit', 'log', 'none', ?)",
    );
    for (let i = 0; i < 25; i++) insert.run(world.keyOf("docs"), later, later, `turn-${i}`);
    const [listed, more] = await unfinished();
    assert.deepEqual([(listed as unknown[]).length, more, (listed as string[][])[0]], [20, 8, all[0]]);
  } finally {
    await world.stop();
  }
});

test("a stopped run keeps the sessions that had a part in it: one that claims its task or is offered it afterwards isn't added", async () => {
  const { world } = await open("after-the-run");
  try {
    const { designation } = await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    const run = world.runs.start(world.project, { goal: "Fix the sign-in emails.", leader: designation });
    await world.propose("lead", {
      workstream: { create: { name: "Emails", purpose: "Working sign-in emails." } },
      tasks: ["reset", "welcome"].map((key) => planTask(key, `Fix the ${key} email`, { agent: world.keyOf("auth"), reviewer: world.keyOf("auth") })),
    });
    const waiting = world.plans.waitingFor(run.id)!;
    world.plans.approve(waiting.id, waiting.revision);
    // Two sessions that aren't in the run have a turn go wrong while it is on, and so has its worker.
    for (const p of ["mobile", "docs", "auth"] as const) await world.turn(p, run.startedAt + 1, "error");
    const record = () => {
      const { unfinished, sessions } = world.runs.record(run.id);
      return [unfinished.turns.map((t) => t.session), unfinished.more, [...sessions.now, ...sessions.earlier].sort()];
    };
    await wait();
    world.runs.stop(run.id);
    const before = record();
    assert.deepEqual(before, [[world.keyOf("auth")], 0, [world.keyOf("auth"), world.keyOf("lead")].sort()]);
    await wait();
    const [reset, welcome] = world.runs.tasks(run.id).map((t) => t.task) as [string, string];
    await world.claim("mobile", reset);
    assert.deepEqual(record(), before, "a claim after the run");
    await world.claims.offer(welcome, world.state.task(welcome)!.revision, world.keyOf("docs"));
    assert.deepEqual(record(), before, "an offer after the run");
  } finally {
    await world.stop();
  }
});

test("housekeeping keeps the ended designations that led a run and removes every other: the run still says that nobody leads it, and who was in it", async () => {
  const { world, runs } = await open("audit-pruned");
  try {
    const first = (await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead)).designation;
    world.runs.start(world.project, { goal: "Everything.", leader: first });
    const second = (await world.claims.designate(world.project, world.keyOf("docs"), ROLE.lead)).designation;
    world.claims.removeDesignation(second);
    // One that led nothing, and that no task's event names.
    const other = (await world.claims.designate(world.project, world.keyOf("docs"), ROLE.review)).designation;
    world.claims.removeDesignation(other);
    const kept = () => (world.db.prepare("SELECT id FROM work_designations WHERE state = 'ended' ORDER BY id").all() as Array<{ id: string }>).map((d) => d.id);
    assert.deepEqual(kept(), [first, second, other].sort());
    const told = async () => {
      const { leader, leaders, sessions } = (await runs())[0];
      return [leader, leaders.map((l: Json) => l.until !== null), sessions.earlier];
    };
    const was = [null, [true, true], [world.keyOf("docs"), world.keyOf("lead")]];
    assert.deepEqual(await told(), was);
    // 91 days later, by the clock housekeeping goes by.
    (world.claims as unknown as { clock: () => number }).clock = () => Date.now() + 91 * 86_400_000;
    world.claims.sweep();
    assert.deepEqual(await told(), was);
    assert.deepEqual(kept(), [first, second].sort());
    assert.equal(world.db.prepare("SELECT 1 FROM work_events WHERE designation = ?").get(other), undefined, "its events go with it, as before");
  } finally {
    await world.stop();
  }
});
