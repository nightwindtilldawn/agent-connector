// Team, milestone 3 (docs/adr/0007-team-coordination-loop.md, "The leader's view"; docs/team.md): the leader of a
// run sees the work on that run's tasks, and loops of sessions waiting on each other are found. These tests hold that
// the view is given only to the session of the designation that leads a run that hasn't ended, only for that run's
// tasks its designation covers, only while Team is on and the designation grants the action at the caller's trust,
// and that every other agent's list_tasks stays exactly as it was.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { WaitingLoop } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { MIGRATIONS } from "../src/migrations.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { runTaskOf, TeamRuns } from "../src/team-runs.ts";
import { type AgentCaller, type AgentTask, OVERSEE_LIMITS, WorkClaims } from "../src/working-claims.ts";
import { ClaimError } from "../src/working-errors.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import { REPORT_LIMITS, storedCompletionReport, storedProgressReport } from "../src/working-reports.ts";
import { waitingLoops } from "../src/working-loops.ts";
import { actionTrust, roleTemplate, teamAction } from "../src/working-roles.ts";
import { TASK_LIMITS, WorkingState } from "../src/working-state.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const P = "C:\\work\\project";
const Q = "C:\\work\\q";
const EVIDENCE = [{ label: "PR", ref: "#1" }];
/** The role that leads a team run, and the earlier one that only offers. */
const TEAM_LEADER = "leader-2";
const PLAIN_LEADER = "leader";

type Outcome = { ok: boolean; claim?: string; proposal?: string; review?: string; refused?: string; code?: string };

function setup(
  options: {
    scope?: () => string | null;
    place?: (workspace: string | null) => string | null;
    /** Whether the project a folder is in can be told for certain at this reading (Projects.projectNow). */
    certain?: () => boolean;
    db?: ReturnType<typeof openDb>;
  } = {},
) {
  const db = options.db ?? openDb(":memory:");
  const ws = new WorkingState(db);
  const access = new AgentAccess(db);
  let now = 1_000_000;
  const inQ = new Set<string>();
  const workspace = (session: string) => `${inQ.has(session) ? "q" : "p"}/${session}`;
  const projectOf = (w: string | null) => (w === null ? null : w.startsWith("q/") ? Q : w.startsWith("p/") ? P : null);
  const runs: TeamRuns = new TeamRuns(db, { settings: (project) => claims.settings(project), clock: () => ++now });
  const claims: WorkClaims = new WorkClaims(db, ws, {
    scopeIdentity: options.scope,
    scopeProject: options.place ?? ((w) => (w?.startsWith("p/") ? P : null)),
    access,
    projectOf,
    projectNow: (w) => ((options.certain?.() ?? true) ? projectOf(w) : undefined),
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
  /** The owner changes some fields of a task and keeps the rest as they are, its status and evidence included. */
  const amend = (id: string, change: Record<string, unknown>) => {
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...stored } = ws.task(id)!;
    return ws.update({ ...stored, ...change }, revision);
  };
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
  /**
   * A run led by a leader appointed without Team, as a ledger from before that was refused holds it. No run starts so
   * now. Where storage refuses it too (the plans milestone adds that), the rule is lifted for this one row and put back.
   */
  const earlierRun = (leader: string, ...ids: string[]) => {
    const rule = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'team_runs_led_to_plan'").get() as { sql: string } | undefined;
    if (rule) db.exec("DROP TRIGGER team_runs_led_to_plan");
    db.prepare(
      "INSERT INTO team_runs(id, project, leader, leader_scope, goal, state, turn_limit, turns_used, started_at) VALUES ('earlier-run', ?, ?, '', 'Ship the importer.', 'running', 30, 0, ?)",
    ).run(P, leader, now);
    if (rule) db.exec(rule.sql);
    for (const id of ids) runs.recordTask("earlier-run", { task: id, key: id, revision: ws.task(id)!.revision });
    return runs.run("earlier-run")!;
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
    /** The owner confirms a proposal as the board shows it now. */
    confirm: (proposal: string) => claims.decideProposal(proposal, true, claims.board().tasks.find((t) => t.proposal?.id === proposal)?.proposal?.shown),
    inQ,
    caller,
    tasks,
    edit,
    amend,
    ok,
    open,
    designate,
    run,
    earlierRun,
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

/** Workstreams one and two in the project, and the owner's scope decisions on them. */
function scopes(s: ReturnType<typeof setup>) {
  const insert = s.db.prepare("INSERT INTO workstreams(id,project,name,position,state,revision,created_at,updated_at) VALUES(?,?,?,?,'active',0,1,1)");
  insert.run("one", P, "One", 0);
  insert.run("two", P, "Two", 1);
  const apply = async (r: Record<string, unknown>) =>
    s.claims.applyScope(s.claims.previewScope({ project: P, ...r } as Parameters<WorkClaims["previewScope"]>[0]).token);
  const grant = async (session: string, scope: string, role = TEAM_LEADER) => {
    const made = (await apply({ kind: "grant", scope, role, session: `claude:${session}` })) as unknown as { designation: string };
    assert.equal(typeof made.designation, "string");
    return made.designation;
  };
  return { apply, grant };
}

/**
 * A report of exactly this many bytes as it is stored, filled out by the text given to `of`. That text is two bytes a
 * character, so a report over the limit in bytes is still within it in characters.
 */
function sizedReport(bytes: number, of: (text: string) => object): string {
  const room = bytes - Buffer.byteLength(JSON.stringify(of("")));
  const json = JSON.stringify(of("é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2)));
  assert.equal(Buffer.byteLength(json), bytes);
  assert.ok(json.length < REPORT_LIMITS.bytes);
  return json;
}

/** Ids that differ between two ledgers, replaced so two answers can be compared word for word. */
const plain = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(v) ? "<id>" : v)).replace(
      /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g,
      "<time>",
    ),
  );

test("the registries: leading a team run is a role of its own beside the earlier one, defined in full, and its two added actions are Team's", () => {
  assert.equal(actionTrust("oversee"), "corroborated");
  // Proposing a plan asks the owner for a decision and changes nothing itself: any session the engine can route to.
  assert.equal(actionTrust("propose"), "routing");
  assert.deepEqual(
    [teamAction("offer"), teamAction("review"), teamAction("oversee"), teamAction("propose"), teamAction("nothing")],
    [false, false, true, true, false],
  );
  const team = roleTemplate(TEAM_LEADER)!;
  // In full from the start: a recorded role never changes, so the milestone that adds the plan tool adds no action.
  assert.deepEqual([team.actions, team.exclusive, team.team], [["offer", "oversee", "propose"], true, true]);
  assert.equal(
    team.summary,
    "Can offer a Ready task to a session, propose a plan for a team run it leads, and see the work on that run's tasks. The whole project has at most one leader, and so does each workstream.",
  );
  // The earlier role's words are what they were before Team.
  assert.equal(roleTemplate(PLAIN_LEADER)?.summary, "Can offer a Ready task to a session. A project has at most one.");
  // The earlier role is as every ledger recorded it.
  assert.deepEqual(
    [roleTemplate(PLAIN_LEADER)?.actions, roleTemplate(PLAIN_LEADER)?.exclusive, roleTemplate(PLAIN_LEADER)?.team],
    [["offer"], true, undefined],
  );
  assert.notEqual(team.label, roleTemplate(PLAIN_LEADER)?.label);
});

test("a leader of the whole project and one of each workstream lead at the same time, as the role's words say", async () => {
  const s = setup({ scope: () => "root+common-1" });
  s.open();
  const { grant } = scopes(s);
  const leaders = [await s.designate("lead", TEAM_LEADER), await grant("one-lead", "one"), await grant("two-lead", "two")];
  const live = () => (s.db.prepare("SELECT id FROM work_designations WHERE state = 'live'").all() as Array<{ id: string }>).map((d) => d.id).sort();
  assert.deepEqual(live(), [...leaders].sort());
  // Another of the same part of the project takes the place of the one there, and of no other.
  const next = await grant("one-next", "one");
  assert.deepEqual(live(), [leaders[0], next, leaders[2]].sort());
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

test("every agent's list_tasks is the same, word for word, with Team off, with Team on and no run, and with a run led by a designation that doesn't grant the action, or whose leader such a one replaced", async () => {
  const scene = async (team: "off" | "ask", withRun: "led" | "replaced" | null) => {
    const s = setup();
    s.open({ team, acceptance: "owner-after-review", offers: "designated" });
    s.tasks("a", "b", "c");
    if (withRun === "replaced") s.run(await s.designate("first", TEAM_LEADER), "a", "b", "c");
    // The earlier role: the one a project with Team off can have.
    const leader = await s.designate("lead", PLAIN_LEADER);
    const reviewer = await s.designate("rev", "reviewer");
    if (withRun === "led") s.earlierRun(leader, "a", "b", "c");
    if (withRun === "replaced") {
      // A run started now is led only by a designation that grants "propose": replaced by the earlier role, its
      // leader leaves it without one, and the owner can't name the earlier role to lead it.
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
  const off = await scene("off", null);
  const on = await scene("ask", null);
  const led = await scene("ask", "led");
  const replaced = await scene("ask", "replaced");
  assert.deepEqual(on.answers, off.answers);
  assert.deepEqual(led.answers, off.answers);
  assert.deepEqual(replaced.answers, off.answers);
  for (const each of [off, on, led, replaced]) assert.ok(!/overseen|overseeNote|waitingLoops|oversee|"propose"/.test(JSON.stringify(each.answers)));
  // The owner's page is told what the run's leader lacks, so it can ask the owner to appoint the session again.
  assert.deepEqual(led.lacks, ["oversee", "propose"]);
  // A run without a leader lacks nothing by this reading: the page asks for a leader, not for another appointment.
  assert.deepEqual(replaced.lacks, []);
});

test("the board lists each project's loops by themselves: another project's many don't take the room of this one's", async () => {
  const s = setup();
  s.open({ limits: { claimsPerSession: 5 } });
  s.claims.setSettings(Q, { mode: "allow", team: "ask", limits: { writesPerMinute: 600 } });
  /** Two sessions of a project that wait on each other. */
  const pair = (project: string, name: string) => {
    const ids = [`${name}-a`, `${name}-b`];
    s.ws.create(ids.map((id) => ({ id, title: id, objective: id, acceptance: [id], project })));
    if (project === Q) for (const id of ids) s.inQ.add(id);
    const held = ids.map((id) => s.claim(id, id));
    ids.forEach((id, i) => {
      s.report(id, { claim: held[i], progress: "blocked", blocker: "Needs the other.", blockedOn: ids[1 - i] });
    });
  };
  for (let i = 0; i <= OVERSEE_LIMITS.loops; i++) pair(P, `p${i}`);
  pair(Q, "q");
  const board = s.claims.board();
  const of = (project: string) => board.waitingLoops!.filter((l) => l.project === project).length;
  assert.deepEqual([of(P), of(Q), board.waitingLoopsMore], [OVERSEE_LIMITS.loops, 1, [P]]);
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
  assert.ok(!/oversee|"propose"|waitingLoops|teamRoles|Team leader/.test(JSON.stringify(board)));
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
  // The Team role is listed now, marked as part of Team, and the board says which projects it can be given in: the
  // one with Team on, and not this one. The owner is never offered a designation the engine refuses.
  assert.deepEqual(
    mixed.roles.map((r) => [r.id, r.team]),
    [
      [PLAIN_LEADER, undefined],
      [TEAM_LEADER, true],
      ["reviewer", undefined],
      ["coordinator", true],
      // The coordinator that can be given authority (ADR 0012): a Team role too, and off where Team is off.
      ["coordinator-2", true],
      // The arbiter of a review dispute (ADR 0011, decision 4): a Team role too, and off where Team is off.
      ["arbiter", true],
    ],
  );
  const team = [TEAM_LEADER, "coordinator", "coordinator-2", "arbiter"];
  assert.deepEqual(mixed.teamRoles, { [Q]: team });
  await assert.rejects(s.claims.designate(P, "claude:next", TEAM_LEADER), /Team is Off in this project/);
  // What the board says is what the engine does, project by project.
  s.claims.setSettings(P, { team: "ask" });
  assert.deepEqual(s.claims.board().teamRoles, { [P]: team, [Q]: team });
  s.claims.setSettings(Q, { team: "off" });
  assert.deepEqual(s.claims.board().teamRoles, { [P]: team });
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
  assert.ok(!/oversee|"propose"/.test(JSON.stringify([await s.listTasks(s.caller("lead")), s.claims.board()])));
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
  assert.equal(s.confirm(proposal).state, "confirmed");
  // Milestone 5 makes this step unnecessary: every completed task goes through a hook there that calls
  // `TeamRuns.taskCompleted`, which records the revision the completion produced as the run's. On this milestone
  // nothing calls it, so the owner's approval of the task as it stands does that here.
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

test("a turn that only a late copy of the log held never stands for the holder's last one, running or ended", async () => {
  const s = setup();
  s.open();
  s.tasks("a");
  s.run(await s.designate("lead", TEAM_LEADER), "a");
  s.claim("w1", "a");
  const late = (at: number, ended: string) =>
    s.db.prepare("UPDATE turn_records SET late = 1 WHERE id = ?").run(s.turn("claude:w1", at, null).lastInsertRowid) &&
    s.db.prepare("UPDATE turn_records SET ended = ?, ended_at = started_at + 5000, closed_by = 'log' WHERE ended IS NULL").run(ended);
  s.turn("claude:w1", 2_000_000, "usage-limit");
  late(1_900_000, "error");
  assert.equal(s.listed(s.caller("lead"), "a").overseen?.lastTurn?.ended, "usage-limit");
  s.turn("claude:w1", 2_200_000, null);
  const running = s.listed(s.caller("lead"), "a").overseen!;
  assert.deepEqual([running.lastTurn?.ended, running.lastEndedTurn?.ended], [null, "usage-limit"]);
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

test("a run's task edited since its approval shows the leader nothing of the work on it, though it stays reserved as one of the run's tasks", async () => {
  const s = setup();
  s.open();
  s.tasks("a", "b");
  s.run(await s.designate("lead", TEAM_LEADER), "a", "b");
  s.edit("a", { objective: "Do a, and more." });
  // The restriction still holds for the edited task: that lookup answers at any revision, and isn't this view's.
  assert.equal(runTaskOf(s.db, "a")?.approved, false);
  // The edited task is worked on before the owner approves it as it stands, by a session waiting on the other's.
  const a = s.claim("w1", "a");
  const b = s.claim("w2", "b");
  s.report("w1", { claim: a, note: "On the edited task.", progress: "blocked", blocker: "Waiting.", blockedOn: "b" });
  s.report("w2", { claim: b, progress: "blocked", blocker: "Waiting too.", blockedOn: "a" });
  const before = await s.listTasks(s.caller("lead"));
  assert.deepEqual(
    before.tasks.map((t) => [t.id, t.overseen?.holder]),
    [
      ["a", undefined],
      ["b", "claude:w2"],
    ],
  );
  assert.equal(before.tasks.find((t) => t.id === "a")?.overseen, undefined);
  assert.equal("waitingLoops" in before, false, "a loop through a task the leader isn't shown isn't shown either");
  assert.ok(!/claude:w1|On the edited task/.test(JSON.stringify(before)));
  // Approved as it stands, it is shown, and so is the loop.
  s.runs.approveTask("a", s.ws.task("a")!.revision);
  const after = await s.listTasks(s.caller("lead"));
  assert.deepEqual(
    after.tasks.map((t) => t.overseen?.holder),
    ["claude:w1", "claude:w2"],
  );
  assert.equal((after.waitingLoops as WaitingLoop[]).length, 1);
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

test("a run is led only by a designation that grants proposing: a leader that only offers can't start it, be named to lead it, or take it over by replacing its leader", async () => {
  const s = setup();
  s.open({ offers: "designated" });
  s.tasks("a");
  const refused = (code: string, message: RegExp) => (error: unknown) => {
    assert.ok(error instanceof ClaimError);
    assert.deepEqual([error.code, message.test(error.message)], [code, true], error.message);
    return true;
  };
  const appointAgain = refused("run-leader-role", /appointed as leader before Team, so it can't propose a plan\. Appoint it as Team leader/);
  const plainLeader = await s.designate("lead", PLAIN_LEADER);
  assert.throws(() => s.runs.start(P, { goal: "Ship the importer.", leader: plainLeader }), appointAgain);
  assert.equal(s.runs.openRun(P), null);
  // One that leads nothing at all is refused as before, in other words.
  const reviewer = await s.designate("rev", "reviewer");
  assert.throws(() => s.runs.start(P, { goal: "Ship the importer.", leader: reviewer }), refused("run-leader", /designated as leader in this project now/));

  const first = await s.designate("lead", TEAM_LEADER);
  const run = s.run(first, "a");
  s.claim("w1", "a");
  assert.equal(s.listed(s.caller("lead"), "a").overseen?.holder, "claude:w1");
  // Another session, or the same one, appointed with the earlier role: it replaces the leader and doesn't take the
  // run, which runs on with no leader.
  for (const session of ["next", "lead"]) {
    const offersOnly = await s.designate(session, PLAIN_LEADER);
    assert.deepEqual([s.runs.run(run.id)?.leader, s.runs.run(run.id)?.leaderSession, s.runs.run(run.id)?.state], [null, null, "running"]);
    assert.equal(s.listed(s.caller(session), "a").overseen, undefined);
    assert.throws(() => s.runs.setLeader(run.id, offersOnly), appointAgain);
    assert.equal(s.runs.run(run.id)?.leader, null);
    // A Team leader appointed after it doesn't take the run by itself: the owner names it.
    const again = await s.designate(session, TEAM_LEADER);
    assert.equal(s.runs.run(run.id)?.leader, null);
    assert.equal(s.runs.setLeader(run.id, again).leader, again);
    assert.equal(s.listed(s.caller(session), "a").overseen?.holder, "claude:w1");
  }
  // One Team leader replaced by another keeps the run led, in the same decision.
  const last = await s.designate("last", TEAM_LEADER);
  assert.equal(s.runs.run(run.id)?.leader, last);
});

test("the leader is told whom an open task is kept for, also one that took the run over, and not where it could review the task or somebody holds it", async () => {
  const s = setup();
  s.open({ acceptance: "owner-after-review" });
  s.tasks("a", "b");
  const run = s.run(await s.designate("lead", TEAM_LEADER), "a", "b");
  s.runs.setAgent("a", "claude:w1");
  const seen = (session: string, task = "a") => s.listed(s.caller(session), task).overseen;
  assert.deepEqual([seen("lead"), seen("lead", "b")], [{ run: run.id, reservedFor: "claude:w1" }, { run: run.id }]);

  await s.designate("next", TEAM_LEADER);
  assert.deepEqual([seen("lead"), seen("next")?.reservedFor], [undefined, "claude:w1"]);
  // One that could review it is told no name, as it is told no holder.
  const reviewer = await s.designate("next", "reviewer");
  assert.ok(!JSON.stringify(s.claims.view(s.caller("next"))).includes("claude:w"));
  s.claims.removeDesignation(reviewer);
  s.claim("w1", "a");
  assert.deepEqual([seen("next")?.holder, seen("next")?.reservedFor], ["claude:w1", undefined]);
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

test("an answer never names a holder in one place and hides it in another, at whichever reading placement or the project's identity becomes unreadable", async () => {
  /** Readable for this many readings and unreadable after them, or the other way round, counted from when an answer starts. */
  let place = { reads: 0, flip: Number.POSITIVE_INFINITY, first: true };
  let proof = { reads: 0, flip: Number.POSITIVE_INFINITY, first: true };
  let team = { reads: 0, flip: Number.POSITIVE_INFINITY, first: true };
  const readable = (r: typeof place) => (r.reads++ < r.flip ? r.first : !r.first);
  const s = setup({
    place: (w) => (readable(place) && w?.startsWith("p/") ? P : null),
    scope: () => (readable(proof) ? "root+common-1" : null),
    certain: () => readable(team),
  });
  s.open({ acceptance: "owner" });
  s.tasks("a", "b", "c");
  const { apply, grant } = scopes(s);
  for (const task of ["a", "b"]) await apply({ kind: "delegate", scope: "one", task });
  const leader = await grant("lead", "one");
  await grant("lead", "one", "reviewer");
  // Task a was completed once by the session that holds it again: its evidence would name that session.
  s.confirm(s.propose("w1", s.claim("w1", "a"), "a"));
  s.amend("a", { status: "open" });
  s.claims.setSettings(P, { acceptance: "owner-after-review" });
  s.run(leader, "a", "b", "c");
  const a = s.claim("w1", "a");
  const b = s.claim("w2", "b");
  s.propose("w1", a, "a");
  s.propose("w2", b, "b");
  s.report("w1", { claim: a, progress: "blocked", blocker: "Waiting.", blockedOn: "b" });
  s.report("w2", { claim: b, progress: "blocked", blocker: "Waiting too.", blockedOn: "a" });

  const answer = async () => JSON.stringify(await s.listTasks(s.caller("lead")));
  const whole = JSON.parse(await answer()) as { tasks: AgentTask[]; waitingLoops: WaitingLoop[] };
  assert.deepEqual(
    whole.tasks.filter((t) => t.overseen).map((t) => [t.id, !!t.review, t.overseen?.holder]),
    [
      ["a", true, undefined],
      ["b", true, undefined],
    ],
  );
  assert.deepEqual(
    whole.waitingLoops.map((l) => l.steps),
    [
      [
        { task: "a", waitsOn: "b" },
        { task: "b", waitsOn: "a" },
      ],
    ],
  );
  const seen = new Set<string>();
  for (const which of ["place", "proof"] as const)
    for (const first of [true, false])
      for (let flip = 0; flip <= 12; flip++) {
        const reading = { reads: 0, flip, first };
        if (which === "place") place = reading;
        else proof = reading;
        const text = await answer();
        const said = JSON.parse(text) as typeof whole;
        const at = `${which} ${first ? "lost" : "back"} after ${flip}`;
        assert.ok(!/claude:w[12]/.test(text), `${at}: ${text.match(/.{80}claude:w[12].{20}/)?.[0]}`);
        // The whole view or none of it, never a part: what one task's entry says, the loops say too.
        const overseen = said.tasks.filter((t) => t.overseen).length;
        assert.deepEqual([overseen, said.waitingLoops?.length ?? 0], overseen ? [2, 1] : [0, 0], at);
        assert.equal(said.tasks.filter((t) => t.review).length, overseen, at);
        seen.add(overseen ? "all" : "none");
        place = { reads: 0, flip: Number.POSITIVE_INFINITY, first: true };
        proof = { reads: 0, flip: Number.POSITIVE_INFINITY, first: true };
      }
  assert.deepEqual([...seen].sort(), ["all", "none"]);
  // The same for the reading Team's own rules go by. Lost, the leader's view is gone whole, and its Team designation
  // with it. What it can review isn't Team's and stays, so the holders stay hidden: it must not be told them for
  // having lost its view.
  for (const first of [true, false])
    for (let flip = 0; flip <= 4; flip++) {
      team = { reads: 0, flip, first };
      const text = await answer();
      const said = JSON.parse(text) as typeof whole & { designations: Array<{ role: string }> };
      const at = `team ${first ? "lost" : "back"} after ${flip}`;
      assert.ok(!/claude:w[12]/.test(text), at);
      const overseen = said.tasks.filter((t) => t.overseen).length;
      // It is read once for a whole answer, so only the first reading counts.
      const told = flip === 0 ? !first : first;
      assert.deepEqual([overseen, said.waitingLoops?.length ?? 0, said.designations.length], told ? [2, 1, 2] : [0, 0, 1], at);
      assert.equal(said.tasks.filter((t) => t.review).length, 2, at);
    }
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
  const progressOf = (bytes: number) => {
    const json = sizedReport(bytes, (text) => ({ schema: "report/1", revision: 1, summary: "Stuck.", next: text }));
    assert.ok(storedProgressReport(json), "nothing but its size is wrong with it");
    return json;
  };
  const store = (report: string) =>
    s.db
      .prepare(
        "INSERT INTO work_claim_notes(claim, seq, at, text, progress, blocker, report, blocked_on) SELECT ?, max(seq) + 1, max(at) + 1, 'Stuck.', NULL, NULL, ?, NULL FROM work_claim_notes",
      )
      .run(a, report);
  const seen = () => s.listed(s.caller("lead"), "a").overseen?.agentReported;
  // The largest report there may be is shown whole.
  const largest = progressOf(REPORT_LIMITS.bytes);
  store(largest);
  assert.deepEqual(seen()?.latestReport?.report, JSON.parse(largest));
  assert.deepEqual([seen()?.blocker?.length, seen()?.blockerTruncated], [500, true]);
  // One byte more and it isn't. Nor is an earlier report passed off as the latest.
  store(progressOf(REPORT_LIMITS.bytes + 1));
  assert.deepEqual([seen()?.latestNote?.text, seen()?.latestReport], ["Stuck.", undefined]);
  assert.ok(JSON.stringify(s.claims.view(s.caller("lead"))).length < 6_000, "the whole answer stays small");
});

test("a stored completion proposal is bounded where the leader reads it, waiting or confirmed: a report over the limit is left out, and evidence past the limit too", async () => {
  const links = Array.from({ length: TASK_LIMITS.evidence + 5 }, (_, i) => ({ label: `Link ${i}`, ref: `#${i}` }));
  for (const bytes of [REPORT_LIMITS.bytes, REPORT_LIMITS.bytes + 1]) {
    const s = setup();
    s.open();
    s.tasks("a", "b");
    s.run(await s.designate("lead", TEAM_LEADER), "a", "b");
    const criteria = [0, 1].map((index) => ({ index, status: "met", evidence: [0] }));
    const report = sizedReport(bytes, (text) => ({ schema: "report/1", revision: 1, criteria, limitations: text }));
    assert.ok(storedCompletionReport(report), "nothing but its size is wrong with it");
    const store = (session: string, task: string, evidence: unknown[]) =>
      s.db
        .prepare("INSERT INTO work_proposals(id, claim, task, revision, evidence, state, at, report) VALUES (?, ?, ?, 1, ?, 'pending', 1, ?)")
        .run(`stored-${task}`, s.claim(session, task), task, JSON.stringify(evidence), report);
    const shown = (task: string) => {
      const c = s.listed(s.caller("lead"), task).overseen?.agentReported?.completion;
      return [c?.proposal, c?.state, c?.evidence, c?.report];
    };
    const expected = bytes > REPORT_LIMITS.bytes ? null : (JSON.parse(report) as unknown);
    store("w1", "a", links);
    assert.deepEqual(shown("a"), ["stored-a", "pending", links.slice(0, TASK_LIMITS.evidence), expected], `${bytes} bytes, waiting`);
    store("w2", "b", EVIDENCE);
    assert.equal(s.confirm("stored-b").state, "confirmed");
    s.runs.approveTask("b", s.ws.task("b")!.revision);
    assert.deepEqual(shown("b"), ["stored-b", "confirmed", EVIDENCE, expected], `${bytes} bytes, confirmed`);
  }
});

test("a leader for one workstream sees nothing of another workstream's tasks, and a task moved out of its scope leaves the view", async () => {
  const proof = "root+common-1";
  const s = setup({ scope: () => proof });
  s.open({ offers: "designated" });
  s.tasks("a", "b", "c", "d");
  const { apply, grant } = scopes(s);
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

test("loops of sessions waiting on each other are found from the task each blocked holder names, whatever their length", () => {
  const claim = (session: string, task: string, blockedOn: string | null = null, project = P) => ({ project, session, task, blockedOn });
  const none = { loops: [], more: false };
  // Nobody waits, or the wait ends at a task nobody holds or at a holder that isn't waiting.
  assert.deepEqual(waitingLoops([]), none);
  assert.deepEqual(waitingLoops([claim("x", "a", "b"), claim("y", "b")]), none);
  assert.deepEqual(waitingLoops([claim("x", "a", "gone")]), none);
  // A session waiting on its own other task waits on nobody else.
  assert.deepEqual(waitingLoops([claim("x", "a", "b"), claim("x", "b", "a")]), none);
  // Two sessions.
  assert.deepEqual(waitingLoops([claim("y", "b", "a"), claim("x", "a", "b")]), {
    loops: [
      {
        project: P,
        sessions: 2,
        steps: [
          { session: "x", task: "a", waitsOn: "b" },
          { session: "y", task: "b", waitsOn: "a" },
        ],
      },
    ],
    more: false,
  });
  // Three sessions, through tasks that aren't the ones waited on: x waits on y's other task, and so on round.
  const three = waitingLoops([
    claim("x", "a", "y-other"),
    claim("y", "y-other"),
    claim("y", "b", "z-other"),
    claim("z", "z-other"),
    claim("z", "c", "a"),
    claim("bystander", "d", "a"),
  ]);
  assert.deepEqual(three.loops, [
    {
      project: P,
      sessions: 3,
      steps: [
        { session: "x", task: "a", waitsOn: "y-other" },
        { session: "y", task: "b", waitsOn: "z-other" },
        { session: "z", task: "c", waitsOn: "a" },
      ],
    },
  ]);
  // Loops that share a session are each listed: x and y wait on each other, and so do x and z.
  assert.deepEqual(
    waitingLoops([claim("x", "a", "b"), claim("y", "b", "a"), claim("x", "a2", "c"), claim("z", "c", "a2")]).loops.map((l) =>
      l.steps.map((step) => `${step.session}:${step.task}>${step.waitsOn}`).join(" "),
    ),
    ["x:a>b y:b>a", "x:a2>c z:c>a2"],
  );
  // Shortest first, and each loop once, whichever session it is read from: two sessions, then the three round.
  const nested = waitingLoops([claim("x", "a", "b"), claim("y", "b", "c"), claim("z", "c", "a"), claim("z", "c2", "b"), claim("y", "b2", "c2")]);
  assert.deepEqual(
    nested.loops.map((l) => l.steps.map((step) => step.session).join(">")),
    ["y>z", "x>y>z"],
  );
  assert.equal(nested.more, false);

  // A loop is found whatever its length. A plan has up to 20 tasks, so a loop inside one run is always listed whole.
  const ring = (n: number, prefix = "s") =>
    Array.from({ length: n }, (_, i) => claim(`${prefix}${String(i).padStart(3, "0")}`, `${prefix}-t${i}`, `${prefix}-t${(i + 1) % n}`));
  assert.ok(OVERSEE_LIMITS.loopSteps >= 20);
  for (const n of [9, 20]) {
    const found = waitingLoops(ring(n));
    assert.deepEqual(
      [found.more, found.loops.length, found.loops[0]?.sessions, found.loops[0]?.steps.length, found.loops[0]?.truncated],
      [false, 1, n, n, undefined],
      `${n}`,
    );
  }
  // A longer one is listed cut short, with a mark that says so and its whole length: never left out.
  const long = waitingLoops(ring(OVERSEE_LIMITS.loopSteps + 5));
  assert.deepEqual(
    [long.more, long.loops.length, long.loops[0]?.sessions, long.loops[0]?.steps.length, long.loops[0]?.truncated],
    [false, 1, OVERSEE_LIMITS.loopSteps + 5, OVERSEE_LIMITS.loopSteps, true],
  );
  assert.deepEqual(long.loops[0].steps[0], { session: "s000", task: "s-t0", waitsOn: "s-t1" });
  const huge = waitingLoops(ring(400));
  assert.deepEqual([huge.loops.length, huge.loops[0]?.sessions, huge.loops[0]?.truncated], [1, 400, true]);

  // More loops than are listed is said too. Twenty separate pairs are all listed; a twenty-first sets the mark.
  const pairs = (n: number) => Array.from({ length: n }, (_, i) => [claim(`p${i}a`, `pa${i}`, `pb${i}`), claim(`p${i}b`, `pb${i}`, `pa${i}`)]).flat();
  assert.deepEqual([waitingLoops(pairs(OVERSEE_LIMITS.loops)).loops.length, waitingLoops(pairs(OVERSEE_LIMITS.loops)).more], [OVERSEE_LIMITS.loops, false]);
  assert.deepEqual(
    [waitingLoops(pairs(OVERSEE_LIMITS.loops + 1)).loops.length, waitingLoops(pairs(OVERSEE_LIMITS.loops + 1)).more],
    [OVERSEE_LIMITS.loops, true],
  );
  // A crowd that all wait on each other has far more loops than are listed: the shortest are, and the mark is set.
  const crowd = Array.from({ length: 12 }, (_, i) => [
    claim(`c${i}`, `t${i}`),
    ...Array.from({ length: 12 }, (_, j) => claim(`c${i}`, `c${i}-waits-on-${j}`, `t${j}`)).filter((_, j) => j !== i),
  ]).flat();
  const many = waitingLoops(crowd);
  assert.deepEqual([many.loops.length, many.more], [OVERSEE_LIMITS.loops, true]);
  assert.ok(many.loops.every((l) => l.steps.length === 2));
  // And a crowd never crowds out another group of sessions: each group that waits on itself has a loop listed.
  const both = waitingLoops([...crowd, ...ring(9, "r")]);
  assert.deepEqual([both.loops.length, both.more], [OVERSEE_LIMITS.loops, true]);
  assert.deepEqual(
    both.loops.filter((l) => l.sessions === 9).map((l) => l.steps[0].session),
    ["r000"],
  );
  // Thirty groups, each a crowd of its own, in one project: the listing is full and the mark is set, in good time.
  const groups = Array.from({ length: 30 }, (_, g) =>
    Array.from({ length: 6 }, (_, i) => [
      claim(`g${g}-${i}`, `g${g}-t${i}`),
      ...Array.from({ length: 6 }, (_, j) => claim(`g${g}-${i}`, `g${g}-${i}-waits-on-${j}`, `g${g}-t${j}`)).filter((_, j) => j !== i),
    ]).flat(),
  ).flat();
  const started = Date.now();
  const crowded = waitingLoops(groups);
  assert.deepEqual([crowded.loops.length, crowded.more], [OVERSEE_LIMITS.loops, true]);
  assert.ok(Date.now() - started < 2_000);

  // Two separate loops, each in its own project, in a fixed order.
  const two = waitingLoops([
    claim("q2", "qb", "qa", Q),
    claim("q1", "qa", "qb", Q),
    claim("x", "a", "b"),
    claim("y", "b", "a"),
    // The same session ids in another project are other waits.
    claim("x", "elsewhere", "b", Q),
  ]);
  assert.deepEqual(
    two.loops.map((l: WaitingLoop) => [l.project, l.steps.map((step) => step.session).join(">")]),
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
      sessions: 2,
      steps: [
        { session: "claude:o1", task: "x", waitsOn: "y" },
        { session: "claude:o2", task: "y", waitsOn: "x" },
      ],
    },
    { project: P, sessions: 3, steps: runLoop },
  ]);
  assert.equal("waitingLoopsMore" in s.claims.board(), false);
  // The leader sees the run's loop, and nothing of the one outside its run.
  const view = s.claims.view(s.caller("lead"));
  assert.deepEqual(view.waitingLoops, [{ project: P, sessions: 3, steps: runLoop }]);
  const answer = await s.listTasks(s.caller("lead"));
  assert.deepEqual(answer.waitingLoops, [{ project: P, sessions: 3, steps: runLoop }]);
  assert.equal("waitingLoopsMore" in answer, false);
  // Nobody else is told of any loop: not a holder inside it, not a bystander.
  for (const session of ["w1", "o1", "other"]) {
    assert.equal(s.claims.view(s.caller(session)).waitingLoops, undefined);
    assert.equal("waitingLoops" in (await s.listTasks(s.caller(session))), false);
  }
  // Where the leader could review the tasks in the loop, its steps don't name their holders.
  const reviewer = await s.designate("lead", "reviewer");
  assert.deepEqual(s.claims.view(s.caller("lead")).waitingLoops, [
    { project: P, sessions: 3, steps: runLoop.map((step) => ({ task: step.task, waitsOn: step.waitsOn })) },
  ]);
  s.claims.removeDesignation(reviewer);
  assert.deepEqual(s.claims.view(s.caller("lead")).waitingLoops, [{ project: P, sessions: 3, steps: runLoop }]);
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

test("a loop closed only by a task outside the run isn't shown to the leader, though its sessions hold the run's tasks too", async () => {
  const s = setup();
  s.open();
  s.tasks("a", "b", "x");
  const leader = await s.designate("lead", TEAM_LEADER);
  s.run(leader, "a", "b");
  const a = s.claim("w1", "a");
  s.claim("w2", "b");
  const x = s.claim("w2", "x");
  s.report("w1", { claim: a, progress: "blocked", blocker: "Needs b.", blockedOn: "b" });
  // The holder of b waits too, but for its other task, which is not the run's.
  s.report("w2", { claim: x, progress: "blocked", blocker: "Needs a.", blockedOn: "a" });
  assert.equal(s.claims.board().waitingLoops?.length, 1, "the owner is shown it");
  const view = s.claims.view(s.caller("lead"));
  assert.equal(view.waitingLoops, undefined);
  assert.equal(view.tasks.find((t) => t.id === "a")?.overseen?.blockedOn, "b", "what the leader covers it still sees");
});

test("a loop of nine sessions inside one run reaches the owner and the leader, and a longer one is listed cut short with its length", async () => {
  const s = setup();
  s.open();
  const ids = Array.from({ length: 9 }, (_, i) => `t${i}`);
  s.tasks(...ids);
  const leader = await s.designate("lead", TEAM_LEADER);
  s.run(leader, ...ids);
  const held = ids.map((id, i) => s.claim(`w${i}`, id));
  ids.forEach((_, i) => {
    s.report(`w${i}`, { claim: held[i], progress: "blocked", blocker: "Needs the next.", blockedOn: ids[(i + 1) % ids.length] });
  });
  const steps = ids.map((id, i) => ({ session: `claude:w${i}`, task: id, waitsOn: ids[(i + 1) % ids.length] }));
  assert.deepEqual(s.claims.board().waitingLoops, [{ project: P, sessions: 9, steps }]);
  assert.deepEqual(s.claims.view(s.caller("lead")).waitingLoops, [{ project: P, sessions: 9, steps }]);
  assert.deepEqual((await s.listTasks(s.caller("lead"))).waitingLoops, [{ project: P, sessions: 9, steps }]);

  // Outside the run, a ring of more sessions than a loop lists: the owner's board has it, cut short and marked.
  const more = Array.from({ length: OVERSEE_LIMITS.loopSteps + 2 }, (_, i) => `x${String(i).padStart(2, "0")}`);
  s.tasks(...more);
  const others = more.map((id, i) => s.claim(`o${String(i).padStart(2, "0")}`, id));
  more.forEach((_, i) => {
    s.report(`o${String(i).padStart(2, "0")}`, { claim: others[i], progress: "blocked", blocker: "Needs the next.", blockedOn: more[(i + 1) % more.length] });
  });
  const board = s.claims.board().waitingLoops ?? [];
  assert.deepEqual(
    board.map((l) => [l.sessions, l.steps.length, l.truncated]),
    [
      [9, 9, undefined],
      [OVERSEE_LIMITS.loopSteps + 2, OVERSEE_LIMITS.loopSteps, true],
    ],
  );
  // The leader's own answer is unchanged by it.
  assert.deepEqual(s.claims.view(s.caller("lead")).waitingLoops, [{ project: P, sessions: 9, steps }]);
});

test("the leader is shown a completion only when it completed the task in the run's own project, as one of the run's tasks, and the task has stayed done since", async () => {
  const s = setup();
  s.open();
  // Another project, with Team off.
  s.claims.setSettings(Q, { mode: "allow", team: "off", limits: { writesPerMinute: 600 } });
  s.inQ.add("q1");
  s.tasks("a", "b", "c", "moved", "other", "keep");
  const leader = await s.designate("lead", TEAM_LEADER);
  const run = s.run(leader, "a", "b", "moved", "other", "keep");
  const seen = (task: string) => s.listed(s.caller("lead"), task);
  const approve = (task: string) => s.runs.approveTask(task, s.ws.task(task)!.revision);
  const complete = (session: string, task: string) => {
    const proposal = s.propose(session, s.claim(session, task), task);
    assert.equal(s.confirm(proposal).state, "confirmed");
    assert.equal(s.ws.task(task)?.status, "done");
    return proposal;
  };

  // The owner moves a run task to the other project, a session there completes it, and the owner moves it back and
  // approves it as it stands. That completion was made in another project: its report and evidence stay there.
  s.amend("a", { project: Q });
  assert.equal(seen("a"), undefined, "outside the project, outside the view");
  const elsewhere = complete("q1", "a");
  s.amend("a", { project: P });
  approve("a");
  assert.deepEqual([seen("a").status, seen("a").overseen], ["done", { run: run.id }]);
  assert.ok(!JSON.stringify(s.claims.view(s.caller("lead"))).includes(elsewhere));

  // Completed in the run: shown, and still shown after the owner edits the done task and approves it as it stands.
  const here = complete("w2", "b");
  approve("b");
  assert.deepEqual([seen("b").overseen?.agentReported?.completion?.proposal, seen("b").overseen?.agentReported?.completion?.state], [here, "confirmed"]);
  s.amend("b", { title: "Task b, renamed" });
  approve("b");
  assert.equal(seen("b").overseen?.agentReported?.completion?.proposal, here);
  // The owner reopens it, then marks it done by hand: the earlier completion is not this one's, and isn't shown again.
  s.amend("b", { status: "open" });
  approve("b");
  assert.deepEqual([seen("b").status, seen("b").overseen], ["open", { run: run.id }]);
  s.amend("b", { status: "done" });
  approve("b");
  assert.deepEqual([seen("b").status, seen("b").overseen], ["done", { run: run.id }]);

  // Completed in the run, then moved to the other project and back while it stayed done: it wasn't in this project at
  // every revision since, so its completion isn't shown, though it was made here.
  const moved = complete("w4", "moved");
  approve("moved");
  assert.equal(seen("moved").overseen?.agentReported?.completion?.proposal, moved);
  s.amend("moved", { project: Q });
  s.amend("moved", { project: P });
  approve("moved");
  assert.deepEqual([seen("moved").status, seen("moved").overseen], ["done", { run: run.id }]);

  // A stored completion whose claim was the other project's, on a task that never left this one. The engine writes no
  // such row; the claim's own project is what hides it.
  s.db
    .prepare(
      `INSERT INTO work_claims(id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
       SELECT 'from-q', 'other', ?, 'claude:q1', integration, principal, trust, basis, 'active', 'in_progress', acquired_at, renewed_at FROM work_claims LIMIT 1`,
    )
    .run(Q);
  s.db
    .prepare("INSERT INTO work_proposals(id, claim, task, revision, evidence, state, at) VALUES ('from-q', 'from-q', 'other', 1, ?, 'pending', 1)")
    .run(JSON.stringify(EVIDENCE));
  assert.equal(s.confirm("from-q").state, "confirmed");
  approve("other");
  assert.deepEqual([seen("other").status, seen("other").overseen], ["done", { run: run.id }]);

  // A task completed before it was one of the run's tasks: that completion is not the run's.
  const before = complete("w3", "c");
  s.tick();
  s.runs.recordTask(run.id, { task: "c", key: "c", revision: s.ws.task("c")!.revision });
  assert.deepEqual([seen("c").status, seen("c").overseen], ["done", { run: run.id }]);
  assert.ok(!JSON.stringify(s.claims.view(s.caller("lead"))).includes(before));
  // The owner's own board still has each completion's history: this is only what the leader is shown.
  assert.equal(s.claims.board(true).tasks.find((t) => t.id === "c")?.context?.confirmed?.id, before);
});

test("whether a completion is the run's follows the order things were recorded in, whatever the clock said", async () => {
  const s = setup();
  s.open();
  s.tasks("before", "after", "keep");
  const run = s.run(await s.designate("lead", TEAM_LEADER), "keep");
  const complete = (task: string) => {
    const proposal = s.propose("w1", s.claim("w1", task), task);
    assert.equal(s.confirm(proposal).state, "confirmed");
    return proposal;
  };
  const join = (task: string) => s.runs.recordTask(run.id, { task, key: task, revision: s.ws.task(task)!.revision });
  const times = (task: string) => {
    const r = s.db
      .prepare("SELECT p.decided_at, rt.created_at FROM work_proposals p JOIN team_run_tasks rt ON rt.task = p.task WHERE p.task = ? AND p.state = 'confirmed'")
      .get(task) as { decided_at: number; created_at: number };
    return r.decided_at - r.created_at;
  };
  const shown = (task: string) => s.listed(s.caller("lead"), task).overseen?.agentReported?.completion?.proposal;

  // Completed first, and added to the run in the same millisecond: not the run's completion.
  complete("before");
  s.tick(-1); // recordTask's clock moves on by one
  join("before");
  assert.equal(times("before"), 0);
  assert.deepEqual([s.listed(s.caller("lead"), "before").status, s.listed(s.caller("lead"), "before").overseen], ["done", { run: run.id }]);

  // Added first, then the clock is set back a minute and the task is completed: it is the run's completion.
  join("after");
  s.tick(-60_000);
  const inRun = complete("after");
  s.runs.approveTask("after", s.ws.task("after")!.revision);
  assert.ok(times("after") < 0);
  assert.equal(shown("after"), inRun);

  // Storage records the place itself, for every row whatever writes it, and it never changes.
  const last = () => (s.db.prepare("SELECT max(seq) AS seq FROM work_events").get() as { seq: number }).seq;
  s.tasks("plain", "given");
  s.db.prepare("INSERT INTO team_run_tasks(task, run, key, position, revision, created_at) VALUES ('plain', ?, 'plain', 90, 1, 1)").run(run.id);
  assert.equal((s.db.prepare("SELECT joined_after FROM team_run_tasks WHERE task = 'plain'").get() as { joined_after: number }).joined_after, last());
  assert.throws(() => s.db.prepare("UPDATE team_run_tasks SET joined_after = 0 WHERE task = 'plain'").run(), /never changes/);
  assert.throws(
    () =>
      s.db
        .prepare("INSERT INTO team_run_tasks(task, run, key, position, revision, joined_after, created_at) VALUES ('given', ?, 'given', 91, 1, 0, 1)")
        .run(run.id),
    /never changes/,
  );
});

test("a ledger from before a run's task recorded its place keeps its runs: what was completed before the upgrade isn't shown as the run's, and what is completed after it is", async () => {
  const PLACE = MIGRATIONS.find((m) => m.version === 41)!;
  const file = join(mkdtempSync(join(tmpdir(), "ac-team-view-upgrade-")), "ledger.db");
  const old = openDb(
    file,
    MIGRATIONS.filter((m) => m.version < PLACE.version),
  );
  const s = setup({ db: old });
  s.open();
  s.tasks("early", "late", "keep");
  const run = s.run(await s.designate("lead", TEAM_LEADER), "early", "late", "keep");
  // The board can't be read from a ledger as old as this one is: what it would name is asked for itself.
  const early = s.propose("w1", s.claim("w1", "early"), "early");
  assert.equal(s.claims.decideProposal(early, true, s.claims["team"].shown({ id: early, task: "early" }, "board")).state, "confirmed");
  s.runs.approveTask("early", s.ws.task("early")!.revision);
  old.close();

  const t = setup({ db: openDb(file) });
  assert.equal(t.runs.openRun(P)?.id, run.id);
  assert.deepEqual([t.listed(t.caller("lead"), "early").status, t.listed(t.caller("lead"), "early").overseen], ["done", { run: run.id }]);
  const proposal = t.propose("w1", t.claim("w1", "late"), "late");
  t.confirm(proposal);
  t.runs.approveTask("late", t.ws.task("late")!.revision);
  assert.equal(t.listed(t.caller("lead"), "late").overseen?.agentReported?.completion?.proposal, proposal);
  t.db.close();
});

test("the review cutoff a run's task carries is the number of a working-state event about the task, never a time", async () => {
  const s = setup();
  s.open();
  s.tasks("a");
  const leader = await s.designate("lead", TEAM_LEADER);
  const run = s.run(leader, "a");
  assert.equal(s.runs.tasks(run.id)[0].reviewCutoff, null);
  const event = () =>
    s.db.prepare("SELECT seq, task, action FROM work_events WHERE task = 'a' AND action = 'set-reviewer' ORDER BY seq DESC LIMIT 1").get() as
      | { seq: number; task: string; action: string }
      | undefined;
  const latest = () => Number((s.db.prepare("SELECT max(seq) AS seq FROM work_events").get() as { seq: number }).seq);
  const named = s.runs.setReviewer("a", "claude:rev");
  // The change's own event, the latest in the ledger's sequence, and nowhere near the clock (1,000,000 and up here).
  assert.deepEqual([named.reviewCutoff, event()?.seq], [latest(), latest()]);
  assert.ok((named.reviewCutoff ?? 0) < 1_000);
  // What every reader gets, through the one read the rules use.
  assert.equal(runTaskOf(s.db, "a")?.task.reviewCutoff, named.reviewCutoff);
  // Something else is recorded, then the owner clears the reviewer: the cutoff moves forward to that later event.
  s.claim("w1", "a");
  const cleared = s.runs.setReviewer("a", null);
  assert.ok((cleared.reviewCutoff ?? 0) > (named.reviewCutoff ?? 0));
  assert.deepEqual([cleared.reviewCutoff, event()?.seq], [latest(), latest()]);
});

test("the runs route tells the owner's page what the run's leader lacks, and the board carries the loops", async () => {
  const s = setup();
  s.open();
  s.tasks("a");
  // A leader appointed without Team can't start a run. One that already led a run still does.
  const earlier = await s.designate("lead", PLAIN_LEADER);
  assert.throws(
    () => s.run(earlier, "a"),
    (error: unknown) => (error as { code?: string }).code === "run-leader-role",
  );
  const run = s.earlierRun(earlier, "a");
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
      [[run.id, ["oversee", "propose"]]],
    );
    // The owner appoints the session again, with the role that leads a team run: the run follows, and lacks nothing.
    const again = await s.designate("lead", TEAM_LEADER);
    assert.equal(s.runs.run(run.id)?.leader, again);
    assert.deepEqual(
      (await read()).runs.map((r) => r.leaderLacks),
      [[]],
    );
    // The earlier role replaces the Team leader and leaves the run without a leader, which lacks nothing either.
    await s.designate("lead", PLAIN_LEADER);
    assert.equal(s.runs.run(run.id)?.leader, null);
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

test("a session that takes a task in the project it was moved to isn't one of the run's, and its turns aren't either", async () => {
  const s = setup({ place: (w) => (w?.startsWith("p/") ? P : w?.startsWith("q/") ? Q : null) });
  s.open();
  s.claims.setSettings(Q, { mode: "allow", team: "off" });
  s.tasks("a", "b");
  const run = s.run(await s.designate("lead", TEAM_LEADER), "a", "b");
  s.amend("a", { project: Q });
  assert.equal(runTaskOf(s.db, "a"), null);
  s.inQ.add("q1");
  s.claim("q1", "a");
  s.turn("claude:q1", run.startedAt + 1, "error");
  const { sessions, turns, unfinished } = s.runs.record(run.id);
  assert.deepEqual([sessions, turns.map((t) => t.session), unfinished.turns.map((t) => t.session)], [{ now: ["claude:lead"], earlier: [] }, [], []]);
});
