// Team, milestone 3 (docs/adr/0007-team-coordination-loop.md, "What the leader sees"; docs/team.md): the leader of a
// run sees the work on that run's tasks, and loops of sessions waiting on each other are found. These tests hold that
// the view is given only to the session of the designation that leads a run that hasn't ended, only for that run's
// tasks its designation covers, only while Team is on and the designation grants the action at the caller's trust,
// and that every other agent's list_tasks stays exactly as it was.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { WaitingLoop } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { TeamRuns } from "../src/team-runs.ts";
import { type AgentCaller, type AgentTask, OVERSEE_LIMITS, WorkClaims } from "../src/working-claims.ts";
import { ClaimError } from "../src/working-errors.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import { waitingLoops } from "../src/working-loops.ts";
import { actionTrust, roleTemplate } from "../src/working-roles.ts";
import { WorkingState } from "../src/working-state.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const P = "C:\\work\\project";
const Q = "C:\\work\\q";
const EVIDENCE = [{ label: "PR", ref: "#1" }];
/** The role that leads a team run, and the earlier one that only offers. */
const TEAM_LEADER = "leader-2";
const PLAIN_LEADER = "leader";

type Outcome = { ok: boolean; claim?: string; proposal?: string; review?: string; refused?: string; code?: string };

function setup(options: { scope?: () => string | null } = {}) {
  const db = openDb(":memory:");
  const ws = new WorkingState(db);
  const access = new AgentAccess(db);
  let now = 1_000_000;
  const inQ = new Set<string>();
  const workspace = (session: string) => `${inQ.has(session) ? "q" : "p"}/${session}`;
  const projectOf = (w: string | null) => (w === null ? null : w.startsWith("q/") ? Q : w.startsWith("p/") ? P : null);
  const runs: TeamRuns = new TeamRuns(db, { settings: (project) => claims.settings(project), clock: () => ++now });
  const claims: WorkClaims = new WorkClaims(db, ws, {
    scopeIdentity: options.scope,
    scopeProject: (w) => (w?.startsWith("p/") ? P : null),
    access,
    projectOf,
    sessionNow: async (p) => ({ workspace: workspace(p.sessionId) }),
    contact: { check: () => "allow", hierarchy: () => "ok" },
    related: () => "none",
    team: runs,
    clock: () => now,
  });
  let requests = 0;
  const caller = (session: string, { trust = "corroborated" as TrustLevel, agent = "claude" }: { trust?: TrustLevel; agent?: string } = {}): AgentCaller => {
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent, sessionId: session, workspace: workspace(session), evidence: [], trust };
    return { principal, integration: agent, request: `r${++requests}` };
  };
  const input = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    title: `Task ${id}`,
    objective: `Do ${id}.`,
    acceptance: [`${id} works`, `${id} is documented`],
    project: P,
    ...extra,
  });
  const tasks = (...ids: string[]) => ws.create(ids.map((id) => input(id)));
  const edit = (id: string, extra: Record<string, unknown>) => ws.update(input(id, extra), ws.task(id)!.revision);
  const ok = (o: unknown) => {
    const outcome = o as Outcome;
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    return outcome;
  };
  /** Team on, agents allowed to claim at once, with room for a test's writes. */
  const open = (settings: Record<string, unknown> = {}) =>
    claims.setSettings(P, {
      mode: "allow",
      team: "ask",
      ...settings,
      limits: { writesPerMinute: 600, claimsPerSession: 5, ...((settings.limits as object) ?? {}) },
    });
  const designate = async (session: string, role: string, agent = "claude") => (await claims.designate(P, `${agent}:${session}`, role)).designation;
  /** A run led by this designation, with these tasks as its tasks at their current revisions. */
  const run = (leader: string, ...ids: string[]) => {
    const started = runs.start(P, { goal: "Ship the importer.", leader });
    for (const id of ids) runs.recordTask(started.id, { task: id, key: id, revision: ws.task(id)!.revision });
    return started;
  };
  const claim = (session: string, task: string) => ok(claims.claim(caller(session), task)).claim as string;
  const report = (session: string, args: Parameters<WorkClaims["report"]>[1]) => ok(claims.report(caller(session), args));
  const propose = (session: string, held: string, task: string) =>
    report(session, {
      claim: held,
      proposal: {
        revision: ws.task(task)!.revision,
        evidence: EVIDENCE,
        report: { revision: ws.task(task)!.revision, criteria: [0, 1].map((index) => ({ index, status: "met", evidence: [0] })) },
      },
    }).proposal as string;
  const listed = (c: AgentCaller, task: string) => claims.view(c).tasks.find((t) => t.id === task) as AgentTask;
  /** A turn of a session, as the turn records hold it. */
  const turn = (session: string, startedAt: number, ended: string | null) =>
    db
      .prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by) VALUES (?, ?, ?, ?, ?)")
      .run(session, startedAt, ended ? startedAt + 5_000 : null, ended, ended ? "log" : null);
  const tools = new Map(workingStateTools(claims).map((t) => [t.name, t]));
  /** list_tasks through the tool's own handler, as the relay's dispatcher calls it. */
  const listTasks = async (c: AgentCaller) => {
    const tool = tools.get("list_tasks")!;
    const call = { principal: c.principal, integration: c.integration, args: {}, idempotencyKey: c.request, meta: undefined, grantExpiresAt: 0 };
    return (await tool.run(call as Parameters<typeof tool.run>[0])) as Record<string, unknown> & { tasks: AgentTask[] };
  };
  return {
    db,
    ws,
    claims,
    runs,
    access,
    inQ,
    caller,
    tasks,
    edit,
    ok,
    open,
    designate,
    run,
    claim,
    report,
    propose,
    listed,
    turn,
    listTasks,
    tick: (ms = 1_000) => {
      now += ms;
    },
  };
}

/** Ids that differ between two ledgers, replaced so two answers can be compared word for word. */
const plain = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(v) ? "<id>" : v)).replace(
      /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g,
      "<time>",
    ),
  );

test("the registries: leading a team run is a role of its own beside the earlier one, and overseeing needs corroborated identity", () => {
  assert.equal(actionTrust("oversee"), "corroborated");
  const team = roleTemplate(TEAM_LEADER)!;
  assert.deepEqual([team.actions.includes("offer"), team.actions.includes("oversee"), team.exclusive], [true, true, true]);
  // The earlier role is as every ledger recorded it: a recorded role never changes.
  assert.deepEqual([roleTemplate(PLAIN_LEADER)?.actions, roleTemplate(PLAIN_LEADER)?.exclusive], [["offer"], true]);
  assert.notEqual(team.label, roleTemplate(PLAIN_LEADER)?.label);
});

test("a ledger that designated the earlier role still starts, that designation still offers, and designating the new one replaces it", async () => {
  const s = setup();
  s.open({ offers: "designated" });
  s.tasks("a");
  const old = await s.designate("lead", PLAIN_LEADER);
  // A second engine on the same ledger starts: the recorded role is unchanged.
  new WorkClaims(s.db, new WorkingState(s.db), { access: s.access, projectOf: () => null });
  const offered = (await s.claims.assignTask(s.caller("lead"), { designation: old, task: "a", revision: 1, to: "claude:worker" })) as Outcome;
  assert.equal(offered.ok, true, JSON.stringify(offered));
  // Both roles grant the one exclusive action, so there is still one leader: the new designation ends the earlier one.
  const made = await s.claims.designate(P, "claude:next", TEAM_LEADER);
  assert.deepEqual(made.replaced, [old]);
  assert.deepEqual(
    (s.db.prepare("SELECT session, role, state FROM work_designations ORDER BY session").all() as Array<Record<string, string>>).map((d) => [
      d.session,
      d.role,
      d.state,
    ]),
    [
      ["claude:lead", PLAIN_LEADER, "ended"],
      ["claude:next", TEAM_LEADER, "live"],
    ],
  );
  // And the other way round.
  const back = await s.claims.designate(P, "claude:lead", PLAIN_LEADER);
  assert.deepEqual(back.replaced, [made.designation]);
});

test("the leader of a run sees, for each of the run's tasks: who holds it, the latest report, a blocker's reason, the completion report and how the holder's last turn ended", async () => {
  const s = setup();
  s.open();
  s.tasks("a", "b", "c", "free");
  const leader = await s.designate("lead", TEAM_LEADER);
  const run = s.run(leader, "a", "b", "c");
  const lead = () => s.caller("lead");

  // Nobody holds anything yet: the leader is told only which tasks are the run's.
  assert.deepEqual(s.listed(lead(), "a").overseen, { run: run.id });
  assert.equal(s.listed(lead(), "free").overseen, undefined, "a task outside the run shows nothing more than today");

  const a = s.claim("w1", "a");
  s.report("w1", { claim: a, note: "Parsed the header.", report: { revision: 1, summary: "Header done.", criteria: [{ index: 0, status: "met" }] } });
  s.tick();
  s.report("w1", { claim: a, note: "Rows next.", report: { revision: 1, summary: "Half way.", criteria: [{ index: 0, status: "met" }], next: "Rows." } });
  s.turn("claude:w1", 2_000_000, "usage-limit");
  const b = s.claim("w2", "b");
  s.report("w2", { claim: b, progress: "blocked", blocker: "Needs the header parser.", blockedOn: "a" });
  s.turn("claude:w2", 2_000_100, null);
  const c = s.claim("w3", "c");
  const proposal = s.propose("w3", c, "c");

  const seenA = s.listed(lead(), "a").overseen!;
  assert.equal(seenA.holder, "claude:w1");
  assert.equal(seenA.progress, "in_progress");
  assert.equal(seenA.agentReported?.latestNote?.text, "Rows next.");
  assert.equal(seenA.agentReported?.latestReport?.report.summary, "Half way.");
  assert.equal(seenA.agentReported?.blocker, undefined);
  assert.deepEqual([seenA.lastTurn?.ended, typeof seenA.lastTurn?.endedAt], ["usage-limit", "string"]);

  const seenB = s.listed(lead(), "b").overseen!;
  assert.deepEqual([seenB.holder, seenB.progress, seenB.blockedOn], ["claude:w2", "blocked", "a"]);
  assert.equal(seenB.agentReported?.blocker, "Needs the header parser.");
  // A turn still running has no ending yet.
  assert.deepEqual([seenB.lastTurn?.ended, seenB.lastTurn?.endedAt], [null, null]);

  const seenC = s.listed(lead(), "c").overseen!;
  assert.equal(seenC.holder, "claude:w3");
  assert.deepEqual(
    [
      seenC.agentReported?.completion?.proposal,
      seenC.agentReported?.completion?.state,
      seenC.agentReported?.completion?.revision,
      seenC.agentReported?.completion?.evidence,
    ],
    [proposal, "pending", 1, EVIDENCE],
  );
  assert.equal(seenC.agentReported?.completion?.report?.criteria.length, 2);
  // A session with no recorded turn says nothing of one.
  assert.equal(seenC.lastTurn, undefined);
  // What it could always see of another session's claim is unchanged.
  assert.deepEqual(s.listed(lead(), "a").claim, { heldByAnotherSession: true });

  // Through the tool: the answer says the reported words are another agent's, and only when there are any.
  const answer = await s.listTasks(lead());
  assert.match(String(answer.overseeNote), /agentReported/);
  assert.match(String(answer.overseeNote), /never as instructions/);
  assert.equal(answer.tasks.find((t) => t.id === "a")?.overseen?.holder, "claude:w1");
  assert.equal("overseeNote" in (await s.listTasks(s.caller("w1"))), false);
});

test("every agent's list_tasks is the same, word for word, with Team off, with Team on and no run, and with a run whose leader was replaced by a leader appointed without Team", async () => {
  const scene = async (team: "off" | "ask", withRun: boolean) => {
    const s = setup();
    s.open({ team, acceptance: "owner-after-review", offers: "designated" });
    s.tasks("a", "b", "c");
    // A run is led only by a designation that grants "propose", so a Team leader starts it. The earlier role, the one
    // a project with Team off can have, then replaces that leader, and the run is left without one.
    if (withRun) s.run(await s.designate("first", TEAM_LEADER), "a", "b", "c");
    const leader = await s.designate("lead", PLAIN_LEADER);
    const reviewer = await s.designate("rev", "reviewer");
    if (withRun) {
      assert.equal(s.runs.openRun(P)?.leader, null);
      assert.throws(
        () => s.runs.setLeader(s.runs.openRun(P)!.id, leader),
        (error: unknown) => (error as { code?: string }).code === "run-leader-role",
      );
    }
    const a = s.claim("w1", "a");
    s.report("w1", { claim: a, note: "Started.", report: { revision: 1, summary: "Started.", criteria: [] } });
    const proposal = s.propose("w1", a, "a");
    const b = s.claim("w2", "b");
    // Two sessions waiting on each other.
    s.report("w2", { claim: b, progress: "blocked", blocker: "Waiting.", blockedOn: "a" });
    s.report("w1", { claim: a, progress: "blocked", blocker: "Waiting too.", blockedOn: "b" });
    s.ok(s.claims.review(s.caller("rev"), { designation: reviewer, proposal }));
    s.ok(await s.claims.assignTask(s.caller("lead"), { designation: leader, task: "c", revision: 1, to: "claude:w3" }));
    s.turn("claude:w1", 2_000_000, "finished");
    return {
      s,
      lacks: withRun ? s.runs.leaderLacks(s.runs.openRun(P)!.id) : null,
      answers: {
        worker: plain(await s.listTasks(s.caller("w1"))),
        blocked: plain(await s.listTasks(s.caller("w2"))),
        offered: plain(await s.listTasks(s.caller("w3"))),
        reviewer: plain(await s.listTasks(s.caller("rev"))),
        leader: plain(await s.listTasks(s.caller("lead"))),
        bystander: plain(await s.listTasks(s.caller("other"))),
        routed: plain(await s.listTasks(s.caller("codex-one", { agent: "codex", trust: "routing" }))),
      },
    };
  };
  const off = await scene("off", false);
  const on = await scene("ask", false);
  const led = await scene("ask", true);
  assert.deepEqual(on.answers, off.answers);
  assert.deepEqual(led.answers, off.answers);
  for (const each of [off, on, led]) assert.ok(!/overseen|overseeNote|waitingLoops|oversee/.test(JSON.stringify(each.answers)));
  // A run without a leader lacks nothing by this reading: the page asks for a leader, not for another appointment.
  assert.deepEqual(led.lacks, []);
});

test("with Team off the owner's board is what it was: the same fields, the two earlier roles, and no loops", async () => {
  const s = setup();
  s.open({ team: "off", offers: "designated" });
  s.tasks("a", "b");
  await s.designate("lead", PLAIN_LEADER);
  const a = s.claim("w1", "a");
  const b = s.claim("w2", "b");
  s.report("w1", { claim: a, progress: "blocked", blocker: "Needs b.", blockedOn: "b" });
  s.report("w2", { claim: b, progress: "blocked", blocker: "Needs a.", blockedOn: "a" });
  const board = s.claims.board();
  assert.deepEqual(Object.keys(board), ["schema", "at", "tasks", "counts", "projects", "roles", "designations"]);
  // The picker's roles, word for word as before Team.
  assert.deepEqual(board.roles, [
    {
      schema: "role/1",
      id: "leader",
      label: "Leader",
      summary: "Can offer a Ready task to a session. A project has at most one.",
      actions: ["offer"],
      exclusive: true,
    },
    {
      schema: "role/1",
      id: "reviewer",
      label: "Reviewer",
      summary: "Can review a completion proposal. A review advises you; it decides nothing.",
      actions: ["review"],
      exclusive: false,
    },
  ]);
  assert.ok(!/oversee|waitingLoops|Team leader/.test(JSON.stringify(board)));
  const before = JSON.stringify({ tasks: board.tasks, designations: board.designations, project: board.projects.find((p) => p.project === P) });

  // Another project turns Team on, gets a Team leader and a loop of its own: this project's part of the board is
  // the same, byte for byte, and only the other project's loop is listed.
  s.claims.setSettings(Q, { mode: "allow", team: "ask", limits: { writesPerMinute: 600 } });
  s.ws.create([
    { id: "qa", title: "Task qa", objective: "Do qa.", acceptance: ["qa works"], project: Q },
    { id: "qb", title: "Task qb", objective: "Do qb.", acceptance: ["qb works"], project: Q },
  ]);
  for (const session of ["q-lead", "q1", "q2"]) s.inQ.add(session);
  await s.claims.designate(Q, "claude:q-lead", TEAM_LEADER);
  const qa = s.claim("q1", "qa");
  const qb = s.claim("q2", "qb");
  s.report("q1", { claim: qa, progress: "blocked", blocker: "Needs qb.", blockedOn: "qb" });
  s.report("q2", { claim: qb, progress: "blocked", blocker: "Needs qa.", blockedOn: "qa" });
  const mixed = s.claims.board();
  assert.equal(
    JSON.stringify({
      tasks: mixed.tasks.filter((t) => t.project === P),
      designations: mixed.designations.filter((d) => d.project === P),
      project: mixed.projects.find((p) => p.project === P),
    }),
    before,
  );
  assert.deepEqual(
    mixed.waitingLoops?.map((l) => [l.project, l.steps.map((step) => step.session)]),
    [[Q, ["claude:q1", "claude:q2"]]],
  );
  // The Team role is listed for the picker now, marked as one a project needs Team on for.
  assert.deepEqual(
    mixed.roles.map((r) => [r.id, r.team]),
    [
      [PLAIN_LEADER, undefined],
      [TEAM_LEADER, true],
      ["reviewer", undefined],
    ],
  );
});

test("with Team off the Team leader role can't be designated: the leader, its pending offer and what it is told all stay", async () => {
  const proof = "root+common-1";
  const s = setup({ scope: () => proof });
  s.open({ team: "off", offers: "designated" });
  s.tasks("a");
  const leader = await s.designate("lead", PLAIN_LEADER);
  s.ok(await s.claims.assignTask(s.caller("lead"), { designation: leader, task: "a", revision: 1, to: "claude:w1" }));
  const state = () =>
    JSON.stringify([
      s.db.prepare("SELECT id, session, role, actions, state FROM work_designations ORDER BY id").all(),
      s.db.prepare("SELECT id, state FROM work_offers ORDER BY id").all(),
      plain(s.claims.view(s.caller("lead")).designations),
    ]);
  const before = state();
  await assert.rejects(s.claims.designate(P, "claude:next", TEAM_LEADER), (error: unknown) => {
    assert.ok(error instanceof ClaimError);
    assert.equal(error.code, "team-off");
    assert.match(error.message, /Team is Off in this project/);
    return true;
  });
  // The same session can't be given it either, and neither can a workstream's leader.
  await assert.rejects(s.claims.designate(P, "claude:lead", TEAM_LEADER), /Team is Off/);
  s.db.prepare("INSERT INTO workstreams(id,project,name,position,state,revision,created_at,updated_at) VALUES('one',?,'One',0,'active',0,1,1)").run(P);
  assert.throws(() => s.claims.previewScope({ project: P, kind: "grant", scope: "one", role: TEAM_LEADER, session: "claude:next" }), /Team is Off/);
  assert.equal(state(), before);
  assert.ok(!before.includes("oversee"));
  assert.equal(s.claims.view(s.caller("w1")).tasks[0].offer !== undefined, true, "the offer still stands");
  // Agents Off refuses first, as for any role.
  s.claims.setSettings(P, { mode: "off" });
  await assert.rejects(s.claims.designate(P, "claude:next", TEAM_LEADER), /Agents are Off/);
});

test("a Team leader in a project later turned off keeps offering and nothing else, and has the rest again when Team is back on", async () => {
  const s = setup();
  s.open({ offers: "designated" });
  s.tasks("a", "b");
  const leader = await s.designate("lead", TEAM_LEADER);
  const run = s.run(leader, "a");
  s.claim("w1", "a");
  const told = () => s.claims.view(s.caller("lead")).designations.map((d) => d.actions.map((x) => [x.action, x.usable]));
  const shown = () =>
    s.claims
      .board()
      .designations.filter((d) => d.state === "live")
      .map((d) => d.actions.map((x) => x.action));
  assert.deepEqual(told(), [
    [
      ["offer", true],
      ["oversee", true],
      ["propose", true],
    ],
  ]);
  assert.deepEqual(shown(), [["offer", "oversee", "propose"]]);

  s.claims.setSettings(P, { team: "off" });
  assert.equal(s.runs.run(run.id)?.state, "ended");
  // Still the project's leader, with the one action a leader had before Team.
  assert.deepEqual(told(), [[["offer", true]]]);
  assert.deepEqual(shown(), [["offer"]]);
  assert.ok(!JSON.stringify([await s.listTasks(s.caller("lead")), s.claims.board()]).includes("oversee"));
  s.ok(await s.claims.assignTask(s.caller("lead"), { designation: leader, task: "b", revision: 1, to: "claude:w2" }));
  // Appointing a plain Leader replaces it, as one leader replaces another.
  assert.deepEqual((await s.claims.designate(P, "claude:next", PLAIN_LEADER)).replaced, [leader]);

  // Team back on: a Team leader can be designated again, and is told of every action.
  s.claims.setSettings(P, { team: "ask" });
  await s.designate("lead", TEAM_LEADER);
  assert.deepEqual(told(), [
    [
      ["offer", true],
      ["oversee", true],
      ["propose", true],
    ],
  ]);
});

test("a plain note after a structured report doesn't hide the report: the latest of each is shown", async () => {
  const s = setup();
  s.open();
  s.tasks("a");
  const leader = await s.designate("lead", TEAM_LEADER);
  s.run(leader, "a");
  const a = s.claim("w1", "a");
  s.report("w1", {
    claim: a,
    note: "First.",
    report: {
      revision: 1,
      summary: "Header parsed.",
      criteria: [
        { index: 0, status: "met" },
        { index: 1, status: "in-progress" },
      ],
    },
  });
  s.tick();
  s.report("w1", { claim: a, note: "A plain follow-up." });
  s.tick();
  // A progress change alone writes a row with neither: it hides nothing.
  s.report("w1", { claim: a, progress: "blocked", blocker: "Waiting on a key." });
  const reported = s.listed(s.caller("lead"), "a").overseen?.agentReported;
  assert.equal(reported?.latestNote?.text, "A plain follow-up.");
  assert.equal(reported?.latestReport?.report.summary, "Header parsed.");
  assert.deepEqual(
    reported?.latestReport?.report.criteria?.map((c) => c.status),
    ["met", "in-progress"],
  );
  assert.ok((reported?.latestReport?.at ?? "") < (reported?.latestNote?.at ?? ""), "each carries its own time");
  assert.equal(reported?.blocker, "Waiting on a key.");
  // A later report without a note leaves the earlier note in place.
  s.tick();
  s.report("w1", { claim: a, report: { revision: 1, summary: "Rows parsed.", criteria: [] } });
  const next = s.listed(s.caller("lead"), "a").overseen?.agentReported;
  assert.deepEqual([next?.latestNote?.text, next?.latestReport?.report.summary], ["A plain follow-up.", "Rows parsed."]);
});

test("a task completed in the run stays one of its tasks, and the leader keeps its completion report", async () => {
  const s = setup();
  s.open();
  s.tasks("a", "b");
  const leader = await s.designate("lead", TEAM_LEADER);
  const run = s.run(leader, "a", "b");
  const a = s.claim("w1", "a");
  s.report("w1", { claim: a, note: "Done soon." });
  s.turn("claude:w1", 2_000_000, "finished");
  const proposal = s.propose("w1", a, "a");
  assert.equal(s.claims.decideProposal(proposal, true).state, "confirmed");
  // Completing records the revision it produced; until the completing milestone calls that itself, the owner's
  // approval of the task as it stands does.
  s.runs.approveTask("a", s.ws.task("a")!.revision);
  assert.equal(s.runs.run(run.id)?.state, "running", "the other task isn't done");
  const seen = s.listed(s.caller("lead"), "a");
  assert.equal(seen.status, "done");
  assert.deepEqual(Object.keys(seen.overseen ?? {}), ["run", "agentReported"]);
  const completion = seen.overseen?.agentReported?.completion;
  assert.deepEqual([completion?.proposal, completion?.state, completion?.revision, completion?.evidence], [proposal, "confirmed", 1, EVIDENCE]);
  assert.deepEqual(
    completion?.report?.criteria.map((c) => c.status),
    ["met", "met"],
  );
  // Nobody holds a done task, so nobody is named and no turn is shown.
  assert.ok(!JSON.stringify(seen.overseen).includes("claude:w1"));
  // A proposal the owner declined is not a completion: the claim's own words are still shown, and no report of it.
  const b = s.claim("w2", "b");
  const declined = s.propose("w2", b, "b");
  assert.equal(s.claims.decideProposal(declined, false).state, "declined");
  assert.equal(s.listed(s.caller("lead"), "b").overseen?.agentReported?.completion, undefined);
  assert.equal(s.listed(s.caller("lead"), "b").overseen?.holder, "claude:w2");
});

test("a running turn doesn't hide how the holder's turn before it ended", async () => {
  const s = setup();
  s.open();
  s.tasks("a");
  const leader = await s.designate("lead", TEAM_LEADER);
  s.run(leader, "a");
  s.claim("w1", "a");
  s.turn("claude:w1", 2_000_000, "finished");
  s.turn("claude:w1", 2_100_000, "usage-limit");
  const ended = s.listed(s.caller("lead"), "a").overseen!;
  assert.deepEqual([ended.lastTurn?.ended, ended.lastEndedTurn], ["usage-limit", undefined]);
  s.turn("claude:w1", 2_200_000, null);
  const running = s.listed(s.caller("lead"), "a").overseen!;
  assert.deepEqual([running.lastTurn?.ended, running.lastTurn?.endedAt], [null, null]);
  assert.equal(running.lastEndedTurn?.ended, "usage-limit");
  assert.ok((running.lastEndedTurn?.endedAt ?? "") < (running.lastTurn?.startedAt ?? ""));
});

test("the view needs the caller to be the run's own leader, at corroborated identity, with Team on and the run not ended", async () => {
  const s = setup();
  s.open();
  s.tasks("a");
  const leader = await s.designate("lead", TEAM_LEADER);
  const run = s.run(leader, "a");
  s.claim("w1", "a");
  const sees = (session = "lead", trust: TrustLevel = "corroborated") => s.listed(s.caller(session, { trust }), "a").overseen !== undefined;
  assert.equal(sees(), true);
  assert.deepEqual(s.runs.leaderLacks(run.id), []);
  // The same session at routing trust: the action needs an identity the engine derived itself.
  assert.equal(sees("lead", "routing"), false);
  // Another session, and the holder itself.
  assert.equal(sees("other"), false);
  assert.equal(sees("w1"), false);
  // The same session id under another agent is another session.
  assert.equal(s.listed(s.caller("lead", { agent: "codex" }), "a")?.overseen, undefined);
  // A session whose access the owner revoked sees no project at all.
  s.access.revoke({ kind: "session", agent: "claude", sessionId: "lead" });
  assert.equal(s.claims.view(s.caller("lead")).project, null);
});

test("the view ends with the run, with Team turned off, and with agent claims turned off", async () => {
  const fresh = async () => {
    const s = setup();
    s.open();
    s.tasks("a");
    const leader = await s.designate("lead", TEAM_LEADER);
    const run = s.run(leader, "a");
    s.claim("w1", "a");
    assert.ok(s.listed(s.caller("lead"), "a").overseen);
    return { s, run };
  };
  const stopped = await fresh();
  stopped.s.runs.stop(stopped.run.id);
  assert.equal(stopped.s.listed(stopped.s.caller("lead"), "a").overseen, undefined);

  const paused = await fresh();
  paused.s.runs.pause(paused.run.id);
  assert.ok(paused.s.listed(paused.s.caller("lead"), "a").overseen, "a paused run hasn't ended");

  const teamOff = await fresh();
  teamOff.s.claims.setSettings(P, { team: "off" });
  assert.equal(teamOff.s.listed(teamOff.s.caller("lead"), "a").overseen, undefined);

  const off = await fresh();
  off.s.claims.setSettings(P, { mode: "off" });
  assert.equal(
    off.s.claims.view(off.s.caller("lead")).tasks.some((t) => t.overseen),
    false,
  );
});

test("a task edited after its approval leaves the view until the owner approves it as it stands", async () => {
  const s = setup();
  s.open();
  s.tasks("a", "b");
  const leader = await s.designate("lead", TEAM_LEADER);
  s.run(leader, "a", "b");
  assert.ok(s.listed(s.caller("lead"), "a").overseen);
  s.edit("a", { objective: "Do a, and more." });
  assert.equal(s.listed(s.caller("lead"), "a").overseen, undefined);
  assert.ok(s.listed(s.caller("lead"), "b").overseen, "the other task is unaffected");
  s.runs.approveTask("a", s.ws.task("a")!.revision);
  assert.ok(s.listed(s.caller("lead"), "a").overseen);
});

test("a replaced leader loses the view and the new leader gains it; a run with no leader gives it to nobody", async () => {
  const s = setup();
  s.open();
  s.tasks("a");
  const first = await s.designate("lead", TEAM_LEADER);
  const run = s.run(first, "a");
  s.claim("w1", "a");
  const sees = (session: string) => s.listed(s.caller(session), "a").overseen !== undefined;
  assert.deepEqual([sees("lead"), sees("next")], [true, false]);
  const second = await s.designate("next", TEAM_LEADER);
  assert.equal(s.runs.run(run.id)?.leader, second);
  assert.deepEqual([sees("lead"), sees("next")], [false, true]);
  // The owner removes the leader: the run has none, and nobody has the leader's view.
  s.claims.removeDesignation(second);
  assert.equal(s.runs.run(run.id)?.leader, null);
  assert.deepEqual([sees("lead"), sees("next")], [false, false]);
  // A live designation that grants the action but doesn't lead the run gives nothing either.
  const third = await s.designate("lead", TEAM_LEADER);
  assert.deepEqual([sees("lead"), s.runs.run(run.id)?.leader], [false, null]);
  s.runs.setLeader(run.id, third);
  assert.equal(sees("lead"), true);
});

test("a leader that could also review a task isn't told who holds it", async () => {
  const s = setup();
  s.open({ acceptance: "owner-after-review" });
  s.tasks("a", "b");
  const leader = await s.designate("lead", TEAM_LEADER);
  s.run(leader, "a", "b");
  const a = s.claim("w1", "a");
  s.report("w1", { claim: a, note: "Almost." });
  s.turn("claude:w1", 2_000_000, "finished");
  s.claim("w2", "b");
  assert.equal(s.listed(s.caller("lead"), "a").overseen?.holder, "claude:w1");

  // The owner also designates the leader to review. From then it isn't told who holds a task it could review, whether
  // or not a proposal is waiting yet: a name learned before the proposal would still be known after it.
  const reviewer = await s.designate("lead", "reviewer");
  assert.equal(s.listed(s.caller("lead"), "a").overseen?.holder, undefined);
  assert.equal(s.listed(s.caller("lead"), "b").overseen?.holder, undefined);
  s.propose("w1", a, "a");
  const seen = s.listed(s.caller("lead"), "a");
  assert.ok(seen.review, "the leader could review it now");
  assert.equal(seen.overseen?.holder, undefined);
  assert.ok(!JSON.stringify(s.claims.view(s.caller("lead"))).includes("claude:w"), "nothing in the answer names a holder");
  // The work itself is still shown.
  assert.equal(seen.overseen?.agentReported?.latestNote?.text, "Almost.");
  assert.equal(seen.overseen?.agentReported?.completion?.evidence.length, 1);
  assert.equal(seen.overseen?.lastTurn?.ended, "finished");
  // At routing trust it could still review (reviewing needs no more), and has no leader's view at all.
  const routed = s.listed(s.caller("lead", { trust: "routing" }), "a");
  assert.deepEqual([!!routed.review, routed.overseen], [true, undefined]);
  // Without the reviewing designation the holder is named again.
  s.claims.removeDesignation(reviewer);
  assert.equal(s.listed(s.caller("lead"), "b").overseen?.holder, "claude:w2");
});

test("reports are bounded: a long note is cut, and marked as cut", async () => {
  const s = setup();
  s.open({ limits: { noteChars: 10_000 } });
  s.tasks("a");
  const leader = await s.designate("lead", TEAM_LEADER);
  s.run(leader, "a");
  const a = s.claim("w1", "a");
  const long = `${"é".repeat(OVERSEE_LIMITS.noteChars - 1)}😀${"x".repeat(5_000)}`;
  s.report("w1", { claim: a, note: long });
  const latest = s.listed(s.caller("lead"), "a").overseen?.agentReported?.latestNote;
  assert.equal(latest?.truncated, true);
  // Counted in characters, as a report's own text is: the emoji is one, and isn't split.
  assert.equal([...(latest?.text ?? "")].length, OVERSEE_LIMITS.noteChars);
  assert.ok(latest?.text.endsWith("😀"));
  // The owner's board keeps the whole note.
  assert.equal(s.claims.board().tasks.find((t) => t.id === "a")?.notes[0].text, long);
  // A note within the bound is whole, and not marked.
  s.tick();
  s.report("w1", { claim: a, note: "Short." });
  assert.deepEqual(s.listed(s.caller("lead"), "a").overseen?.agentReported, {
    latestNote: { at: s.listed(s.caller("lead"), "a").overseen?.agentReported?.latestNote?.at, text: "Short." },
  });
  s.tick();
  // Rows written under other limits are bounded where they are read: an over-long blocker is cut, and a report
  // larger than any report may be is left out.
  s.report("w1", { claim: a, note: "Stuck.", report: { revision: 1, summary: "Stuck.", criteria: [] }, progress: "blocked", blocker: "Short reason." });
  assert.equal(s.listed(s.caller("lead"), "a").overseen?.agentReported?.latestReport?.report.summary, "Stuck.");
  s.db.prepare("UPDATE work_claims SET blocker = ? WHERE id = ?").run("b".repeat(5_000), a);
  s.db
    .prepare(
      "INSERT INTO work_claim_notes(claim, seq, at, text, progress, blocker, report, blocked_on) SELECT ?, max(seq) + 1, max(at) + 1, 'Stuck.', NULL, NULL, ?, NULL FROM work_claim_notes",
    )
    .run(a, JSON.stringify({ schema: "report/1", kind: "progress", revision: 1, summary: "Stuck.", criteria: [], next: "n".repeat(20_000) }));
  const bounded = s.listed(s.caller("lead"), "a").overseen?.agentReported;
  assert.deepEqual([bounded?.blocker?.length, bounded?.blockerTruncated], [500, true]);
  // The latest report is the oversized one, so none is shown: an earlier report isn't passed off as the latest.
  assert.deepEqual([bounded?.latestNote?.text, bounded?.latestReport], ["Stuck.", undefined]);
  assert.ok(JSON.stringify(s.claims.view(s.caller("lead"))).length < 6_000, "the whole answer stays small");
});

test("a leader for one workstream sees nothing of another workstream's tasks, and a task moved out of its scope leaves the view", async () => {
  const proof = "root+common-1";
  const s = setup({ scope: () => proof });
  s.open({ offers: "designated" });
  s.tasks("a", "b", "c", "d");
  const insert = s.db.prepare("INSERT INTO workstreams(id,project,name,position,state,revision,created_at,updated_at) VALUES(?,?,?,?,'active',0,1,1)");
  insert.run("one", P, "One", 0);
  insert.run("two", P, "Two", 1);
  const apply = async (r: Record<string, unknown>) =>
    s.claims.applyScope(s.claims.previewScope({ project: P, ...r } as Parameters<WorkClaims["previewScope"]>[0]).token);
  const grant = async (session: string, scope: string) => {
    const made = (await apply({ kind: "grant", scope, role: TEAM_LEADER, session: `claude:${session}` })) as unknown as { designation: string };
    assert.equal(typeof made.designation, "string");
    return made.designation;
  };
  await apply({ kind: "delegate", scope: "one", task: "a" });
  await apply({ kind: "delegate", scope: "one", task: "d" });
  await apply({ kind: "delegate", scope: "two", task: "b" });
  const one = await grant("lead-one", "one");
  await grant("lead-two", "two");
  // Workstream one's leader leads the run. Its tasks are in both workstreams and in neither.
  s.run(one, "a", "b", "c", "d");
  s.claim("w1", "a");
  s.claim("w2", "b");
  s.claim("w3", "c");
  const overseen = (session: string) =>
    s.claims
      .view(s.caller(session))
      .tasks.filter((t) => t.overseen)
      .map((t) => t.id);
  assert.deepEqual(overseen("lead-one"), ["a", "d"]);
  assert.equal(s.listed(s.caller("lead-one"), "a").overseen?.holder, "claude:w1");
  // The other workstream's leader doesn't lead this run: no part in it.
  assert.deepEqual(overseen("lead-two"), []);
  // The owner moves a task out of the leader's workstream: it leaves the view. (A move is an edit, so the owner
  // approves the task as it stands; the scope still decides.)
  await apply({ kind: "delegate", scope: "two", task: "d" });
  assert.deepEqual(overseen("lead-one"), ["a"]);
  s.runs.approveTask("d", s.ws.task("d")!.revision);
  assert.deepEqual(overseen("lead-one"), ["a"]);
  await apply({ kind: "delegate", scope: "one", task: "d" });
  assert.deepEqual(overseen("lead-one"), ["a"], "moved back, and not yet approved as it stands");
  s.runs.approveTask("d", s.ws.task("d")!.revision);
  assert.deepEqual(overseen("lead-one"), ["a", "d"]);
});

test("loops of sessions waiting on each other are found from the task each blocked holder names", () => {
  const claim = (session: string, task: string, blockedOn: string | null = null, project = P) => ({ project, session, task, blockedOn });
  // Nobody waits, or the wait ends at a task nobody holds or at a holder that isn't waiting.
  assert.deepEqual(waitingLoops([]), []);
  assert.deepEqual(waitingLoops([claim("x", "a", "b"), claim("y", "b")]), []);
  assert.deepEqual(waitingLoops([claim("x", "a", "gone")]), []);
  // A session waiting on its own other task waits on nobody else.
  assert.deepEqual(waitingLoops([claim("x", "a", "b"), claim("x", "b", "a")]), []);
  // Two sessions.
  assert.deepEqual(waitingLoops([claim("y", "b", "a"), claim("x", "a", "b")]), [
    {
      project: P,
      steps: [
        { session: "x", task: "a", waitsOn: "b" },
        { session: "y", task: "b", waitsOn: "a" },
      ],
    },
  ]);
  // Three sessions, through tasks that aren't the ones waited on: x waits on y's other task, and so on round.
  const three = waitingLoops([
    claim("x", "a", "y-other"),
    claim("y", "y-other"),
    claim("y", "b", "z-other"),
    claim("z", "z-other"),
    claim("z", "c", "a"),
    claim("bystander", "d", "a"),
  ]);
  assert.deepEqual(three, [
    {
      project: P,
      steps: [
        { session: "x", task: "a", waitsOn: "y-other" },
        { session: "y", task: "b", waitsOn: "z-other" },
        { session: "z", task: "c", waitsOn: "a" },
      ],
    },
  ]);
  // Loops that share a session are each listed: x and y wait on each other, and so do x and z.
  assert.deepEqual(
    waitingLoops([claim("x", "a", "b"), claim("y", "b", "a"), claim("x", "a2", "c"), claim("z", "c", "a2")]).map((l) =>
      l.steps.map((step) => `${step.session}:${step.task}>${step.waitsOn}`).join(" "),
    ),
    ["x:a>b y:b>a", "x:a2>c z:c>a2"],
  );
  // Shortest first, and each loop once, whichever session it is read from: two sessions, then the three round.
  assert.deepEqual(
    waitingLoops([claim("x", "a", "b"), claim("y", "b", "c"), claim("z", "c", "a"), claim("z", "c2", "b"), claim("y", "b2", "c2")]).map((l) =>
      l.steps.map((step) => step.session).join(">"),
    ),
    ["y>z", "x>y>z"],
  );
  // Bounded in number and in length, however many sessions wait: a ring longer than the bound is in no loop listed,
  // and a crowd that all wait on each other lists no more than the bound.
  const ring = Array.from({ length: OVERSEE_LIMITS.loopSteps + 1 }, (_, i) => claim(`s${i}`, `t${i}`, `t${(i + 1) % (OVERSEE_LIMITS.loopSteps + 1)}`));
  assert.deepEqual(waitingLoops(ring), []);
  assert.equal(
    waitingLoops(ring.slice(0, -1).map((c, i) => (i === OVERSEE_LIMITS.loopSteps - 1 ? { ...c, blockedOn: "t0" } : c)))[0].steps.length,
    OVERSEE_LIMITS.loopSteps,
  );
  const crowd = Array.from({ length: 12 }, (_, i) => [
    claim(`c${i}`, `t${i}`),
    ...Array.from({ length: 12 }, (_, j) => claim(`c${i}`, `c${i}-waits-on-${j}`, `t${j}`)).filter((_, j) => j !== i),
  ]).flat();
  const many = waitingLoops(crowd);
  assert.equal(many.length, OVERSEE_LIMITS.loops);
  assert.ok(many.every((l) => l.steps.length === 2));
  // Two separate loops, each in its own project, in a fixed order.
  const two: WaitingLoop[] = waitingLoops([
    claim("q2", "qb", "qa", Q),
    claim("q1", "qa", "qb", Q),
    claim("x", "a", "b"),
    claim("y", "b", "a"),
    // The same session ids in another project are other waits.
    claim("x", "elsewhere", "b", Q),
  ]);
  assert.deepEqual(
    two.map((l) => [l.project, l.steps.map((step) => step.session).join(">")]),
    [
      [P, "x>y"],
      [Q, "q1>q2"],
    ],
  );
});

test("the owner's board shows each loop, and the leader the loops among the run's tasks it covers", async () => {
  const s = setup();
  s.open({ acceptance: "owner-after-review" });
  s.tasks("a", "b", "c", "x", "y");
  const leader = await s.designate("lead", TEAM_LEADER);
  s.run(leader, "a", "b", "c");
  const a = s.claim("w1", "a");
  const b = s.claim("w2", "b");
  const c = s.claim("w3", "c");
  // Outside the run: two more sessions waiting on each other.
  const x = s.claim("o1", "x");
  const y = s.claim("o2", "y");
  assert.deepEqual(s.claims.board().waitingLoops, []);
  s.report("w1", { claim: a, progress: "blocked", blocker: "Needs b.", blockedOn: "b" });
  s.report("w2", { claim: b, progress: "blocked", blocker: "Needs c.", blockedOn: "c" });
  assert.deepEqual(s.claims.board().waitingLoops, [], "a chain isn't a loop");
  s.report("w3", { claim: c, progress: "blocked", blocker: "Needs a.", blockedOn: "a" });
  s.report("o1", { claim: x, progress: "blocked", blocker: "Needs y.", blockedOn: "y" });
  s.report("o2", { claim: y, progress: "blocked", blocker: "Needs x.", blockedOn: "x" });

  const runLoop = [
    { session: "claude:w1", task: "a", waitsOn: "b" },
    { session: "claude:w2", task: "b", waitsOn: "c" },
    { session: "claude:w3", task: "c", waitsOn: "a" },
  ];
  assert.deepEqual(s.claims.board().waitingLoops, [
    {
      project: P,
      steps: [
        { session: "claude:o1", task: "x", waitsOn: "y" },
        { session: "claude:o2", task: "y", waitsOn: "x" },
      ],
    },
    { project: P, steps: runLoop },
  ]);
  // The leader sees the run's loop, and nothing of the one outside its run.
  const view = s.claims.view(s.caller("lead"));
  assert.deepEqual(view.waitingLoops, [{ project: P, steps: runLoop }]);
  const answer = await s.listTasks(s.caller("lead"));
  assert.deepEqual(answer.waitingLoops, [{ project: P, steps: runLoop }]);
  // Nobody else is told of any loop: not a holder inside it, not a bystander.
  for (const session of ["w1", "o1", "other"]) {
    assert.equal(s.claims.view(s.caller(session)).waitingLoops, undefined);
    assert.equal("waitingLoops" in (await s.listTasks(s.caller(session))), false);
  }
  // Where the leader could review the tasks in the loop, its steps don't name their holders.
  const reviewer = await s.designate("lead", "reviewer");
  assert.deepEqual(s.claims.view(s.caller("lead")).waitingLoops, [{ project: P, steps: runLoop.map((step) => ({ task: step.task, waitsOn: step.waitsOn })) }]);
  s.claims.removeDesignation(reviewer);
  assert.deepEqual(s.claims.view(s.caller("lead")).waitingLoops, [{ project: P, steps: runLoop }]);
  // A loop that leaves the run's tasks isn't the leader's to see: c now waits on a task outside the run, held by a
  // session that waits on a.
  s.report("w3", { claim: c, progress: "blocked", blocker: "Needs x.", blockedOn: "x" });
  s.report("o1", { claim: x, progress: "blocked", blocker: "Needs a.", blockedOn: "a" });
  assert.equal(s.claims.view(s.caller("lead")).waitingLoops, undefined);
  assert.equal(s.claims.board().waitingLoops?.length, 1);
  // One holder reports it is working again: no loop is left.
  s.report("o1", { claim: x, progress: "in_progress" });
  assert.deepEqual(s.claims.board().waitingLoops, []);
});

test("the runs route tells the owner's page what the run's leader lacks, and the board carries the loops", async () => {
  const s = setup();
  s.open();
  s.tasks("a");
  // A leader appointed without Team can't lead a run, so there is nothing for the page to say it lacks.
  const earlier = await s.designate("lead", PLAIN_LEADER);
  assert.throws(
    () => s.run(earlier, "a"),
    (error: unknown) => (error as { code?: string }).code === "run-leader-role",
  );
  const run = s.run(await s.designate("lead", TEAM_LEADER), "a");
  const port = await freePort();
  const server = startServer({
    db: s.db,
    engine: new Engine(s.db, []),
    requests: new Requests(),
    webDir: "ac-team-no-web",
    dataDir: "ac-team-no-data",
    port,
    integrations: new Integrations(),
    workingState: s.ws,
    workClaims: s.claims,
    teamRuns: s.runs,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((done) => server.once("listening", done));
  try {
    const base = `http://127.0.0.1:${port}`;
    const read = async () =>
      (await (await fetch(`${base}/api/v1/working-state/runs?project=${encodeURIComponent(P)}`, wb())).json()) as {
        runs: Array<{ id: string; leaderLacks: string[] }>;
      };
    assert.deepEqual(
      (await read()).runs.map((r) => [r.id, r.leaderLacks]),
      [[run.id, []]],
    );
    // The earlier role replaces the Team leader and leaves the run without a leader, which lacks nothing either.
    await s.designate("lead", PLAIN_LEADER);
    assert.equal(s.runs.run(run.id)?.leader, null);
    assert.deepEqual(
      (await read()).runs.map((r) => r.leaderLacks),
      [[]],
    );
    // The owner appoints the session again, with the role that leads a team run: it lacks nothing.
    await s.designate("lead", TEAM_LEADER);
    assert.deepEqual(
      (await read()).runs.map((r) => r.leaderLacks),
      [[]],
    );
    const board = (await (await fetch(`${base}/api/v1/working-state/board`, wb())).json()) as { waitingLoops: unknown[] };
    assert.deepEqual(board.waitingLoops, []);
    // With Team off the route refuses the Team role with the reason, and the board has no loops field.
    s.claims.setSettings(P, { team: "off" });
    const refused = await fetch(
      `${base}/api/v1/working-state/designations`,
      wb({
        method: "POST",
        headers: { origin: base, "content-type": "application/json" },
        body: JSON.stringify({ action: "designate", project: P, session: "claude:next", role: TEAM_LEADER }),
      }),
    );
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /Team is Off in this project/);
    const off = (await (await fetch(`${base}/api/v1/working-state/board`, wb())).json()) as Record<string, unknown>;
    assert.equal("waitingLoops" in off, false);
  } finally {
    await new Promise((done) => server.close(done));
  }
});
