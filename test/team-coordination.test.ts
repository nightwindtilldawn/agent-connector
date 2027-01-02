// The project coordinator's authority (docs/adr/0012-project-coordinator-and-team-conversation.md, Decision 9). These
// tests hold that a coordinator decides nothing without an authority the owner wrote that stands and names its exact
// designation, that every act stays inside the terms and the scope, that turns only move and never grow, that
// approving a plan and taking part in its workstream stay apart in both orders, that a stale or repeated request
// changes nothing, and that workstreams go on as they were without a coordinator and when one is removed.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { COORDINATION_LIMITS, PLANS_CONSEQUENCE } from "../src/team-coordination.ts";
import { ClaimError } from "../src/working-errors.ts";
import { code, codeOf, coordinationWorld, planTask, ROLE } from "./team-coordination-world.ts";
import { serveWorkbench, wb } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-coordination-"));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const world = (opts: Parameters<typeof coordinationWorld>[1] = {}) => coordinationWorld(join(root, `w${++made}`), opts);

const ALL = {
  workstreams: {},
  leaders: { role: ROLE.lead, sessions: ["alpha:l2", "beta:l3", "beta:l4", "beta:spare"], endOpen: false },
  turns: {},
  plans: { claimsWithoutAsking: true },
  priority: {},
  dependencies: {},
};

/** Three workstreams with their own leaders, runs and limits, a coordinator, and an authority over all three. */
async function three(powers: Record<string, unknown> = ALL, w = world()) {
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  const c = await w.workstream("Docs", "beta:l3", 10);
  const coordinator = await w.appoint();
  w.grant([a.scope, b.scope, c.scope], powers);
  return { w, a, b, c, coordinator };
}

const limits = (w: ReturnType<typeof world>, ...runs: Array<{ run: { id: string } }>) => runs.map((r) => w.runs.run(r.run.id)!.turnLimit);
const refusedAs = (answer: Record<string, unknown>) => (answer.ok === false ? answer.code : null);

test("workstreams run by themselves without a coordinator, each with its own leader, run and limit", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 5);
  const b = await w.workstream("Mobile", "alpha:l2", 7);
  assert.deepEqual(limits(w, a, b), [5, 7]);
  assert.equal(w.coordination.view(w.project).coordinator, null);
  assert.equal(w.coordination.view(w.project).authority, null);
  assert.equal(w.coordination.any(), false, "the tool is in no list");
  // A session that isn't the coordinator is told nothing of the project.
  assert.deepEqual(refusedAs(await w.reading("alpha:l1")), "not-coordinating");
  assert.equal(w.runs.turnsAuthorized(w.project), 12);
  // One workstream is paused: the other goes on.
  w.runs.pause(a.run.id);
  assert.deepEqual([w.runs.run(a.run.id)!.state, w.runs.run(b.run.id)!.state], ["paused", "running"]);
});

test("a designation alone allows nothing: every act needs an authority the owner wrote, for that exact designation", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  // The reading role can never be given authority.
  const reader = await w.appoint("alpha:coord", ROLE.reads);
  assert.equal(w.coordination.view(w.project).coordinator?.directs, false);
  assert.equal(
    code(() => w.coordination.grant(w.project, { designation: reader, objective: "x", scope: [a.scope], powers: { turns: {} }, minutes: 60, expected: 0 })),
    "not-coordinator",
  );
  // Appointed again with the role that may direct: one coordinator still, and it can do nothing yet.
  const coordinator = await w.appoint();
  assert.equal(w.count("SELECT count(*) AS n FROM work_designations WHERE project = ? AND state = 'live' AND scope = ''", w.project), 1);
  assert.equal(w.coordination.any(), true);
  const read = await w.reading();
  assert.deepEqual([read.ok, read.authority, read.stands], [true, null, false]);
  assert.equal(
    refusedAs(await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 2, seen: { turns: w.runs.turnsRevision(w.project) } })),
    "no-authority",
  );
  assert.deepEqual(limits(w, a, b), [10, 10]);
  // The role is for the whole project only.
  assert.equal(
    code(() =>
      w.claims.previewScope({ kind: "grant", project: w.project, scope: a.scope, role: ROLE.directs, session: "beta:spare", epoch: w.target(a.scope).epoch }),
    ),
    "invalid",
  );
  // With an authority it acts, and only inside it.
  const view = w.grant([a.scope, b.scope], { turns: {} });
  assert.deepEqual([view.stands, view.authority?.revision, view.authority?.designation], [true, 1, coordinator]);
  const moved = await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 2, seen: { turns: w.runs.turnsRevision(w.project) } });
  assert.equal(moved.ok, true);
  assert.deepEqual(limits(w, a, b), [8, 12]);
  // Storage refuses an act written by any other designation, whatever wrote it.
  assert.throws(
    () =>
      w.db
        .prepare(
          `INSERT INTO team_coordination_acts(project, revision, request, request_hash, kind, session, designation, detail, reason, at)
           VALUES (?, 1, 'forged', 'h', 'move-turns', 'alpha:l1', ?, '{}', 'because', ?)`,
        )
        .run(w.project, w.target(a.scope).designation, w.time.now),
    /No authority allows this now/,
  );
});

test("a coordinator is appointed with its authority as one decision: both are made, or neither", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  const terms = { objective: "Keep both moving.", scope: [a.scope, b.scope], powers: { turns: {} }, minutes: 60, actsMax: 5, expected: 0 };
  const appoint = (more: Record<string, unknown> = {}, session = "alpha:coord", role: string = ROLE.directs) =>
    w.coordination.appoint(w.project, session, role, { ...terms, ...more });
  const stands = () => [
    w.count("SELECT count(*) AS n FROM work_designations WHERE project = ? AND scope = ''", w.project),
    w.count("SELECT count(*) AS n FROM team_coordination"),
    w.count("SELECT count(*) AS n FROM work_events WHERE action = 'designate' AND designation IN (SELECT id FROM work_designations WHERE scope = '')"),
    w.count("SELECT count(*) AS n FROM audit_log WHERE action = 'team-coordination-grant'"),
  ];
  const nobody = stands();
  assert.deepEqual(nobody, [0, 0, 0, 0]);
  // What the authority lacks refuses the appointment too, before the session is looked up and after it.
  assert.equal(await codeOf(() => appoint({ objective: " " })), "invalid");
  assert.equal(await codeOf(() => appoint({ powers: {} })), "invalid");
  assert.equal(await codeOf(() => appoint({ powers: { leaders: { role: ROLE.lead, sessions: ["alpha:coord"], endOpen: false } } })), "invalid");
  assert.equal(await codeOf(() => appoint({ scope: ["no-such-workstream"] })), "invalid");
  assert.equal(await codeOf(() => appoint({ expected: 1 })), "stale");
  w.world.identity = null;
  assert.equal(await codeOf(() => appoint()), "scope-unavailable");
  w.world.identity = "root-identity";
  // What the session lacks refuses the authority too. A role that only reads is given no authority.
  assert.equal(await codeOf(() => appoint({}, "alpha:coord", ROLE.reads)), "invalid");
  assert.equal(await codeOf(() => appoint({}, "alpha:nobody")), "session-ineligible");
  w.access.revoke({ kind: "session", agent: "beta", sessionId: "w2" }, "the owner revoked it", w.time.now);
  assert.equal(await codeOf(() => appoint({}, "beta:w2")), "access-revoked");
  assert.deepEqual(stands(), nobody, "a refused appointment leaves nobody appointed and nothing written");
  assert.equal(w.coordination.view(w.project).coordinator, null);
  // Both are made at once, and the authority names the designation made with it.
  const view = await appoint();
  assert.deepEqual(
    [view.coordinator?.session, view.coordinator?.directs, view.stands, view.authority?.revision, view.authority?.actsMax, view.version],
    ["alpha:coord", true, true, 1, 5, 1],
  );
  assert.equal(view.authority?.designation, view.coordinator?.designation);
  assert.equal(view.authority!.until - view.authority!.writtenAt, 60 * 60_000);
  assert.deepEqual(stands(), [1, 1, 1, 1]);
  assert.deepEqual(limits(w, a, b), [10, 10], "no run's limit changes");
  const moved = await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 2, seen: { turns: w.runs.turnsRevision(w.project) } });
  assert.equal(moved.ok, true);
  // A form that was opened while nobody coordinated never replaces who coordinates now, with an authority or without.
  assert.equal(await codeOf(() => appoint({ expected: view.version }, "beta:spare")), "stale");
  assert.equal(w.coordination.view(w.project).stands, true);
  w.claims.removeDesignation(view.coordinator!.designation);
  await w.appoint("alpha:coord", ROLE.reads);
  const reads = w.coordination.view(w.project);
  assert.equal(await codeOf(() => appoint({ expected: reads.version }, "beta:spare")), "stale");
  assert.equal(w.coordination.view(w.project).coordinator?.designation, reads.coordinator?.designation);
  // With nobody appointed again, the next one starts with its own authority, and nothing of the one before.
  w.claims.removeDesignation(reads.coordinator!.designation);
  const next = await appoint({ expected: w.coordination.view(w.project).version, powers: { priority: {} } }, "beta:spare");
  assert.deepEqual([next.coordinator?.session, next.stands, next.authority?.revision, next.actsUsed], ["beta:spare", true, 2, 0]);
  assert.deepEqual(Object.keys(next.authority!.powers), ["priority"]);
});

test("nobody is appointed with an authority where Team is off, or where the project runs one run at a time", async () => {
  const w = world();
  const terms = { objective: "Keep it moving.", scope: [], powers: { workstreams: {} }, minutes: 60, expected: 0 };
  const appoint = () => w.coordination.appoint(w.project, "alpha:coord", ROLE.directs, terms);
  w.runs.setExecution(w.project, "single", w.runs.execution(w.project).revision);
  assert.equal(await codeOf(appoint), "single-run");
  w.runs.setExecution(w.project, "workstreams", w.runs.execution(w.project).revision);
  w.claims.setSettings(w.project, { team: "off", expectedRuns: [] });
  assert.equal(await codeOf(appoint), "team-off");
  assert.equal(w.count("SELECT count(*) AS n FROM work_designations"), 0);
  w.claims.setSettings(w.project, { team: "ask" });
  assert.equal((await appoint()).stands, true);
});

test("an authority is explicit: unknown powers, plans without its consequence, a leader list with the coordinator, and a stale window are refused", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const other = w.stream("Elsewhere");
  await w.appoint();
  const base = (more: Record<string, unknown>) => () => w.grant([a.scope], { turns: {} }, more);
  assert.equal(code(base({ powers: { budgets: {} } })), "invalid");
  assert.equal(code(base({ powers: {} })), "invalid");
  assert.equal(code(base({ powers: { plans: {} } })), "invalid");
  assert.match(
    (() => {
      try {
        w.grant([a.scope], { plans: true });
      } catch (error) {
        return (error as Error).message;
      }
      return "";
    })(),
    new RegExp(PLANS_CONSEQUENCE.slice(0, 40)),
  );
  assert.equal(code(base({ powers: { leaders: { role: ROLE.lead, sessions: ["alpha:coord"], endOpen: false } } })), "invalid");
  assert.equal(code(base({ powers: { leaders: { role: ROLE.review, sessions: ["alpha:l2"], endOpen: false } } })), "invalid");
  assert.equal(code(base({ powers: { leaders: { role: ROLE.lead, sessions: ["alpha:l2"] } } })), "invalid");
  assert.equal(code(base({ minutes: 4 })), "invalid");
  assert.equal(code(base({ minutes: 24 * 60 + 1 })), "invalid");
  assert.equal(code(base({ actsMax: COORDINATION_LIMITS.acts.max + 1 })), "invalid");
  assert.equal(code(base({ scope: ["no-such-workstream"] })), "invalid");
  assert.equal(code(base({ objective: " " })), "invalid");
  // The folder can't be verified: nothing is written.
  w.world.identity = null;
  assert.equal(code(base({})), "scope-unavailable");
  w.world.identity = "root-identity";
  assert.equal(w.grant([a.scope], { turns: {} }).authority?.revision, 1);
  // Two owner windows: the second writes over what it was shown, not over what the first decided.
  assert.equal(
    code(() =>
      w.coordination.grant(w.project, {
        designation: w.coordination.view(w.project).coordinator?.designation,
        objective: "x",
        scope: [a.scope, other],
        powers: { turns: {} },
        minutes: 60,
        expected: 0,
      }),
    ),
    "stale",
  );
  const second = w.grant([a.scope, other], { turns: {}, priority: {} });
  assert.deepEqual([second.authority?.revision, second.authority?.scope.map((s) => s.workstream)], [2, [a.scope, other]]);
  // The first revision was withdrawn by the second, in the statement that wrote it.
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination WHERE project = ? AND withdrawn_at IS NULL", w.project), 1);
  assert.throws(() => w.db.prepare("UPDATE team_coordination SET acts_max = 200 WHERE project = ?").run(w.project), /only withdrawn, once/);
  assert.throws(() => w.db.prepare("DELETE FROM team_coordination").run(), /is kept/);
});

test("turns only move: a move debits first, keeps what is used, never raises the total, and a stale or repeated request changes nothing", async () => {
  const { w, a, b, c } = await three({ turns: {} });
  const total = w.runs.turnsAuthorized(w.project);
  assert.equal(total, 30);
  w.turnsUsed(a.run.id, 7);
  const rev = () => w.runs.turnsRevision(w.project);
  // Only what is unused moves: three of ten are left, and a run keeps what it used.
  assert.equal(refusedAs(await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 4, seen: { turns: rev() } })), "turns-unavailable");
  const read = rev();
  const first = await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 3, request: "move-1", seen: { turns: read } });
  assert.deepEqual([first.ok, first.turns], [true, 3]);
  assert.deepEqual(limits(w, a, b, c), [7, 13, 10]);
  assert.equal(w.runs.turnsAuthorized(w.project), total);
  assert.ok(rev() > read, "a move is a new version of the project's turns");
  // The same id for another request is refused. The same request again answers what was recorded, though what it
  // read is stale by now, and moves nothing.
  const other = await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 2, request: "move-1", seen: { turns: rev() } });
  assert.equal(refusedAs(other), "request-reused", "a different request under the same id");
  const same = await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 3, request: "move-1", seen: { turns: read } });
  assert.deepEqual([same.ok, same.repeated, same.act], [true, true, first.act]);
  assert.deepEqual(limits(w, a, b, c), [7, 13, 10]);
  // Two moves decided from one reading: the second is stale, whatever it asks.
  const both = rev();
  assert.equal((await w.act("move-turns", { from: b.run.id, to: c.run.id, turns: 5, seen: { turns: both } })).ok, true);
  assert.equal(refusedAs(await w.act("move-turns", { from: b.run.id, to: a.run.id, turns: 5, seen: { turns: both } })), "stale");
  assert.deepEqual(limits(w, a, b, c), [7, 8, 15]);
  // Nothing is given to a run that would pass a run's own ceiling, by a paused run, or by an ended one.
  w.runs.pause(b.run.id);
  assert.equal(refusedAs(await w.act("move-turns", { from: b.run.id, to: c.run.id, turns: 1, seen: { turns: rev() } })), "run-paused");
  w.runs.resume(b.run.id);
  w.runs.stop(c.run.id);
  assert.equal(refusedAs(await w.act("move-turns", { from: c.run.id, to: a.run.id, turns: 1, seen: { turns: rev() } })), "run-ended");
  // Ended capacity is retired: what the ended run left unused returned to nobody.
  assert.equal(w.runs.turnsAuthorized(w.project), 15);
  assert.deepEqual(limits(w, a, b), [7, 8]);
  // The run's own history names the engine for a move, never the owner.
  const events = w.db
    .prepare("SELECT action, actor, detail FROM team_run_events WHERE action IN ('turns-moved', 'turns-received') ORDER BY seq")
    .all() as Array<{
    action: string;
    actor: string;
    detail: string;
  }>;
  assert.equal(events.length, 4);
  assert.ok(events.every((e) => e.actor === "engine" && JSON.parse(e.detail).coordination));
});

test("the owner's own limit edit is versioned where turns can move, and the owner's move never changes the total", async () => {
  const { w, a, b } = await three({ turns: {} });
  const shown = { limit: 10, revision: w.runs.turnsRevision(w.project) };
  // The coordinator moves five turns away from the first run after the owner opened the limit dialog.
  assert.equal((await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 5, seen: { turns: shown.revision } })).ok, true);
  assert.deepEqual(limits(w, a, b), [5, 15]);
  // The owner's reduction of the first run to 9, reviewed over 10, would now raise the project to 34. It is refused.
  assert.equal(
    code(() => w.runs.setLimit(a.run.id, 9, shown)),
    "stale",
  );
  assert.equal(
    code(() => w.runs.setLimit(a.run.id, 9)),
    "invalid",
    "an unversioned edit is refused in a project that runs its workstreams independently",
  );
  assert.deepEqual(limits(w, a, b), [5, 15]);
  assert.equal(w.runs.turnsAuthorized(w.project), 30);
  // Reviewed again, the owner's edit goes through, and only the owner raises the total.
  assert.equal(w.runs.setLimit(a.run.id, 9, { limit: 5, revision: w.runs.turnsRevision(w.project) }).turnLimit, 9);
  assert.equal(w.runs.turnsAuthorized(w.project), 34);
  // The owner moves turns by the same transaction and the same version.
  const before = w.runs.turnsRevision(w.project);
  const moved = w.runs.moveTurns({ project: w.project, from: b.run.id, to: a.run.id, amount: 4, revision: before });
  assert.deepEqual([moved.from.turnLimit, moved.to.turnLimit, w.runs.turnsAuthorized(w.project)], [11, 13, 34]);
  assert.equal(
    code(() => w.runs.moveTurns({ project: w.project, from: b.run.id, to: a.run.id, amount: 4, revision: before })),
    "stale",
  );
  assert.equal(
    code(() => w.runs.moveTurns({ project: w.project, from: b.run.id, to: b.run.id, amount: 1, revision: w.runs.turnsRevision(w.project) })),
    "invalid",
  );
  const owners = w.db.prepare("SELECT actor FROM team_run_events WHERE action = 'turns-moved' ORDER BY seq DESC LIMIT 1").get() as { actor: string };
  assert.equal(owners.actor, "owner");
});

test("an escalation for turns is the only way the total rises, and the owner accepts it against what was shown", async () => {
  const { w, a, b } = await three({ turns: {} });
  const asked = await w.act("escalate", { run: a.run.id, limit: 14, words: "Auth needs four more turns to finish its review round." });
  assert.deepEqual([asked.ok, asked.state], [true, "open"]);
  assert.equal(w.runs.turnsAuthorized(w.project), 30, "asking changes nothing");
  assert.equal(refusedAs(await w.act("escalate", { run: a.run.id, limit: 10, words: "Not more than it has." })), "invalid");
  const view = w.coordination.view(w.project);
  const open = view.escalations.find((e) => e.state === "open")!;
  assert.deepEqual([open.kind, open.run, open.seenLimit, open.askedLimit], ["turns", a.run.id, 10, 14]);
  // Turns moved after the page showed the escalation: accepting it over the limit that was shown is refused.
  const shown = { limit: 10, revision: view.turns.revision };
  assert.equal((await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 2, seen: { turns: shown.revision } })).ok, true);
  assert.equal(
    code(() => w.coordination.decide(w.project, { escalation: open.id, decision: "accept", seen: shown })),
    "stale",
  );
  assert.equal(w.runs.turnsAuthorized(w.project), 30);
  const accepted = w.coordination.decide(w.project, { escalation: open.id, decision: "accept", seen: { limit: 8, revision: w.runs.turnsRevision(w.project) } });
  assert.equal(accepted.escalations.find((e) => e.id === open.id)?.state, "accepted");
  assert.equal(w.runs.run(a.run.id)!.turnLimit, 14);
  assert.equal(w.runs.turnsAuthorized(w.project), 36);
  assert.equal(
    code(() => w.coordination.decide(w.project, { escalation: open.id, decision: "decline" })),
    "stale",
    "decided once",
  );
  // A decision in words changes nothing, and is closed once read. At most ten wait at once.
  for (let i = 0; i < COORDINATION_LIMITS.escalations; i++) assert.equal((await w.act("escalate", { words: `Decision ${i}` })).ok, true);
  assert.equal(refusedAs(await w.act("escalate", { words: "One too many." })), "limit");
  const waiting = w.coordination.view(w.project).escalations.filter((e) => e.state === "open");
  assert.equal(waiting.length, COORDINATION_LIMITS.escalations);
  assert.equal(
    code(() => w.coordination.decide(w.project, { escalation: waiting[0].id, decision: "accept" })),
    "invalid",
  );
  assert.equal(
    w.coordination.decide(w.project, { escalation: waiting[0].id, decision: "close" }).escalations.find((e) => e.id === waiting[0].id)?.state,
    "closed",
  );
});

test("each act needs the power for each consequence, inside the scope the owner wrote", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  const outside = await w.workstream("Billing", "beta:l3", 10);
  await w.appoint();
  w.grant([a.scope, b.scope], { priority: {} });
  const turns = () => ({ turns: w.runs.turnsRevision(w.project) });
  // Not granted.
  assert.equal(refusedAs(await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 1, seen: turns() })), "outside-authority");
  assert.equal(refusedAs(await w.act("create-workstream", { name: "Search" })), "outside-authority");
  assert.equal(refusedAs(await w.act("approve-plan", { plan: "none", seen: { plan: 1 } })), "outside-authority");
  assert.equal(refusedAs(await w.act("dependency", { task: "x", on: "y", change: "add", seen: { tasks: {} } })), "outside-authority");
  assert.equal(
    refusedAs(await w.act("name-leader", { workstream: a.scope, session: "beta:spare", seen: { epoch: w.target(a.scope).epoch, ends: [] } })),
    "outside-authority",
  );
  // Granted, and outside the scope.
  w.grant([a.scope, b.scope], { turns: {}, priority: {} });
  assert.equal(refusedAs(await w.act("move-turns", { from: outside.run.id, to: a.run.id, turns: 1, seen: turns() })), "outside-authority");
  assert.equal(refusedAs(await w.act("move-turns", { from: a.run.id, to: outside.run.id, turns: 1, seen: turns() })), "outside-authority");
  assert.equal(refusedAs(await w.act("set-order", { workstreams: [outside.scope, a.scope], seen: { order: 0 } })), "outside-authority");
  assert.deepEqual(limits(w, a, b, outside), [10, 10, 10]);
  // Starting a run has three consequences, so it needs three powers.
  const empty = w.stream("Search");
  await w.lead(empty, "beta:l4");
  w.grant([a.scope, b.scope, empty], { turns: {}, leaders: ALL.leaders });
  const start = () =>
    w.act("start-run", {
      workstream: empty,
      leader: w.target(empty).designation,
      goal: "Make search fast.",
      from: a.run.id,
      turns: 4,
      seen: { ...turns(), epoch: w.target(empty).epoch },
    });
  assert.equal(refusedAs(await start()), "outside-authority");
  w.grant([a.scope, b.scope, empty], { turns: {}, leaders: ALL.leaders, workstreams: {} });
  // Never funded by default.
  assert.equal(
    refusedAs(
      await w.act("start-run", {
        workstream: empty,
        leader: w.target(empty).designation,
        goal: "Make search fast.",
        seen: { ...turns(), epoch: w.target(empty).epoch },
      }),
    ),
    "invalid",
  );
  const started = await start();
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.deepEqual([w.runs.run(a.run.id)!.turnLimit, w.runs.run(started.run as string)!.turnLimit, w.runs.turnsAuthorized(w.project)], [6, 4, 30]);
  const begun = w.db.prepare("SELECT actor, detail FROM team_run_events WHERE run = ? AND action = 'start'").get(started.run as string) as {
    actor: string;
    detail: string;
  };
  assert.equal(begun.actor, "engine");
  // Every act and its reason is recorded, under the revision that allowed it.
  const acts = w.coordination.view(w.project).acts;
  assert.deepEqual(
    acts.map((x) => [x.kind, x.revision, x.reason]),
    [["start-run", 4, "It keeps the work moving."]],
  );
});

test("the cap on acts and the authority's time end it by themselves, and removing the coordinator changes no run", async () => {
  const { w, a, b, coordinator } = await three({ turns: {} });
  w.grant([a.scope, b.scope], { turns: {} }, { actsMax: 2, minutes: 5 });
  const move = () => w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 1, seen: { turns: w.runs.turnsRevision(w.project) } });
  assert.equal((await move()).ok, true);
  assert.equal((await move()).ok, true);
  assert.equal(refusedAs(await move()), "acts-used");
  assert.deepEqual([w.coordination.view(w.project).stands, w.coordination.view(w.project).why], [false, "acts-used"]);
  // A new revision starts a new count. Then its time passes.
  w.grant([a.scope, b.scope], { turns: {} }, { minutes: 5 });
  assert.equal((await move()).ok, true);
  w.time.now += 5 * 60_000;
  assert.equal(refusedAs(await move()), "no-authority");
  assert.equal(w.coordination.view(w.project).why, "expired");
  // Pause all stops it too, and resuming gives nothing back that had ended.
  w.grant([a.scope, b.scope], { turns: {} });
  w.runs.pauseAll();
  assert.equal(refusedAs(await move()), "no-authority");
  w.runs.resumeAll();
  assert.equal((await move()).ok, true);
  // The owner withdraws it: final for that revision.
  assert.equal(w.coordination.withdraw(w.project, w.coordination.view(w.project).version).why, "withdrawn");
  assert.equal(refusedAs(await move()), "no-authority");
  // The owner removes the coordinator: the authority is withdrawn with the designation, and every run is as it was.
  w.grant([a.scope, b.scope], { turns: {} });
  const before = limits(w, a, b);
  const states = () => [a, b].map((x) => [w.runs.run(x.run.id)!.state, w.runs.run(x.run.id)!.leader]);
  const stood = states();
  w.claims.removeDesignation(coordinator);
  assert.deepEqual([w.coordination.view(w.project).coordinator, w.coordination.view(w.project).why], [null, "designation-ended"]);
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination WHERE project = ? AND withdrawn_at IS NULL", w.project), 0);
  assert.deepEqual(limits(w, a, b), before);
  assert.deepEqual(states(), stood);
  assert.equal(refusedAs(await move()), "not-coordinating");
  // A new coordinator starts with nothing: the old authority doesn't carry over to another designation.
  await w.appoint("beta:spare");
  assert.equal(
    refusedAs(await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 1, seen: { turns: w.runs.turnsRevision(w.project) } }, "beta:spare")),
    "no-authority",
  );
  // What it did stays recorded.
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_acts WHERE project = ?", w.project), 4);
  assert.throws(() => w.db.prepare("DELETE FROM team_coordination_acts").run(), /is kept/);
});

test("revoking the coordinator's session, or its whole integration, while an authority stands ends the authority with the designation: nothing is decided afterwards and restoring access gives nothing back", async () => {
  for (const subject of [{ kind: "session", agent: "alpha", sessionId: "coord" } as const, { kind: "integration", integration: "alpha" } as const]) {
    const { w, a, b, c } = await three({ turns: {} });
    const move = (seen = w.runs.turnsRevision(w.project)) => w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 2, seen: { turns: seen } });
    assert.equal((await move()).ok, true, "the authority stands and is used");
    const stood = w.coordination.view(w.project);
    assert.deepEqual([stood.stands, stood.coordinator?.session], [true, "alpha:coord"]);
    const before = {
      limits: limits(w, a, b, c),
      total: w.runs.turnsAuthorized(w.project),
      turns: w.runs.turnsRevision(w.project),
      acts: w.count("SELECT count(*) AS n FROM team_coordination_acts WHERE project = ?", w.project),
    };
    const states = () => [a, b, c].map((x) => [w.runs.run(x.run.id)!.state, w.runs.run(x.run.id)!.leader]);
    const runs = states();

    w.access.revoke(subject, "the owner revoked it", w.time.now);

    // The designation ended in the revocation's own statement, and the authority that named it ended with it.
    const view = w.coordination.view(w.project);
    assert.deepEqual([view.coordinator, view.stands, view.why], [null, false, "designation-ended"]);
    assert.equal(
      w.count("SELECT count(*) AS n FROM team_coordination WHERE project = ? AND withdrawn_at IS NULL", w.project),
      0,
      "no authority is left open in storage",
    );
    // Every act is refused, with what the coordinator read before and with a fresh reading, and nothing moved.
    assert.equal(refusedAs(await move(before.turns)), "not-coordinating");
    assert.equal(refusedAs(await move()), "not-coordinating");
    assert.equal(refusedAs(await w.act("escalate", { decision: "Carry on without me?" })), "not-coordinating");
    assert.deepEqual(limits(w, a, b, c), before.limits);
    assert.deepEqual([w.runs.turnsAuthorized(w.project), w.runs.turnsRevision(w.project)], [before.total, before.turns]);
    assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_acts WHERE project = ?", w.project), before.acts, "a refused act records no act");
    // No run ended or paused for it. Revoking the one session leaves every workstream with its own leader. Revoking
    // the integration also ends the leaders that are its sessions, as a revocation does, and nobody else's.
    const ofIntegration = (x: { run: { id: string } }) => subject.kind === "integration" && x !== c;
    assert.deepEqual(
      states(),
      [a, b, c].map((x, i) => (ofIntegration(x) ? ["running", null] : runs[i])),
    );

    // Restored access revives neither the designation nor the authority.
    w.access.restore(subject);
    assert.equal(refusedAs(await move()), "not-coordinating");
    assert.equal(w.coordination.view(w.project).coordinator, null);
    // Appointed again, the session is a new designation: the old authority doesn't name it, and only a new one from the owner does.
    await w.appoint();
    assert.equal(refusedAs(await move()), "no-authority");
    w.grant([a.scope, b.scope, c.scope], { turns: {} });
    assert.equal((await move()).ok, true);
    assert.equal(w.runs.turnsAuthorized(w.project), before.total);
  }
});

test("a leader is named only inside the terms: a listed session, the exact leaders the coordinator read, and no open work ended without the owner's word", async () => {
  const { w, a, b } = await three();
  const at = () => w.target(a.scope);
  const before = at();
  const ends = [before.designation];
  const name = (session: string, seen: Record<string, unknown> = { epoch: at().epoch, ends }) => w.act("name-leader", { workstream: a.scope, session, seen });
  // Outside the list, the coordinator itself, and a session that leads another run.
  assert.equal(refusedAs(await name("alpha:w1")), "outside-authority");
  assert.equal(refusedAs(await name("alpha:coord")), "outside-authority");
  assert.equal(refusedAs(await name("alpha:l2")), "participant-unavailable");
  // What it read is stale: another epoch, or other leaders than the ones that would end.
  assert.equal(refusedAs(await name("beta:spare", { epoch: before.epoch - 1, ends })), "stale");
  assert.equal(refusedAs(await name("beta:spare", { epoch: before.epoch, ends: [] })), "stale");
  // A session that isn't open now.
  w.world.closed.add("beta:spare");
  assert.equal(refusedAs(await name("beta:spare")), "session-ineligible");
  w.world.closed.delete("beta:spare");
  // The folder isn't the one the authority was written for.
  w.world.identity = "another-root";
  assert.ok(["scope-unavailable", "no-authority"].includes(refusedAs(await name("beta:spare")) as string));
  w.world.identity = "root-identity";
  assert.deepEqual(at(), before, "nothing changed");
  const named = await name("beta:spare");
  assert.equal(named.ok, true, JSON.stringify(named));
  const now = at();
  assert.deepEqual([now.session, now.run, w.runs.run(a.run.id)!.leaderSession], ["beta:spare", a.run.id, "beta:spare"]);
  assert.notEqual(now.designation, before.designation);
  // The designation's history names the engine, and so does the run's.
  const made = w.db.prepare("SELECT actor, reason FROM work_events WHERE designation = ? AND action = 'designate'").get(now.designation) as {
    actor: string;
    reason: string;
  };
  assert.deepEqual([JSON.parse(made.actor), made.reason], [{ kind: "engine", component: "team-coordination" }, "coordination"]);
  const led = w.db.prepare("SELECT actor FROM team_run_events WHERE run = ? AND action = 'set-leader' ORDER BY seq DESC LIMIT 1").get(a.run.id) as {
    actor: string;
  };
  assert.equal(led.actor, "engine");
  // Never a whole-project leader, and never outside the scope.
  assert.equal(refusedAs(await w.act("name-leader", { workstream: "", session: "beta:l4", seen: { epoch: 0, ends: [] } })), "invalid");
  const other = w.stream("Billing");
  assert.equal(
    refusedAs(await w.act("name-leader", { workstream: other, session: "beta:l4", seen: { epoch: w.target(other).epoch, ends: [] } })),
    "outside-authority",
  );
  void b;
});

test("a plan it may decide is shown with its tasks, and with no session one of them names", async () => {
  const { w, a, b, c } = await three();
  const read = async (args: Record<string, unknown> = {}) => {
    const answer = await w.call("alpha:coord", "team_coordinate", args);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    return new Map((answer.plans as Array<Record<string, any>>).map((p) => [p.run as string, p]));
  };
  const tasks = [
    planTask("parse", { agent: "beta:w1", reviewer: "alpha:r1", objective: "Parse it. beta:w1 knows how; localhost:4321 shows it." }),
    planTask("store", { dependencies: ["parse"], ownerOnly: true }),
  ];
  assert.deepEqual(await w.propose("alpha:l1", a.run, a.scope, tasks), { ok: true, state: "received" });
  // Not its own to decide: that one names it, and the next one's workstream is hidden from agents.
  assert.deepEqual(await w.propose("alpha:l2", b.run, b.scope, [planTask("ship", { reviewer: "alpha:coord" })]), { ok: true, state: "received" });
  assert.deepEqual(await w.propose("beta:l3", c.run, c.scope, [planTask("write")]), { ok: true, state: "received" });
  w.plans.describeWorkstream(c.scope, { hideFromAgents: true });
  const plans = await read();
  assert.deepEqual(plans.get(a.run.id)!.tasks, [
    {
      key: "parse",
      title: "Task parse",
      objective: "Parse it. a session knows how; localhost:4321 shows it.",
      acceptance: ["parse works"],
      dependencies: [],
      worker: true,
      reviewer: true,
    },
    {
      key: "store",
      title: "Task store",
      objective: "Do store.",
      acceptance: ["store works"],
      dependencies: ["parse"],
      worker: false,
      reviewer: false,
      ownerOnly: true,
    },
  ]);
  const named = plans.get(b.run.id)!;
  assert.deepEqual([named.mayDecide, "tasks" in named], [false, false]);
  const hidden = plans.get(c.run.id)!;
  assert.deepEqual([hidden.mayDecide, "tasks" in hidden], [false, false]);
  assert.match(hidden.why, /hid that workstream/);
  assert.equal("tasks" in (await read({ plan: hidden.plan })).get(c.run.id)!, false, "nor by its id");
  // What it can't read it can't approve.
  assert.equal(refusedAs(await w.act("approve-plan", { plan: hidden.plan, seen: { plan: hidden.revision } })), "workstream-hidden");
  assert.equal(w.plans.plan(hidden.plan)!.state, "proposed");
  // Shown again, it can be read.
  w.plans.describeWorkstream(c.scope, { hideFromAgents: false });
  assert.deepEqual(
    (await read()).get(c.run.id)!.tasks.map((t: { key: string }) => t.key),
    ["write"],
  );
});

test("no plan is shown under an authority that doesn't stand, whenever it was proposed", async () => {
  const stops: Array<[string, RegExp, (w: ReturnType<typeof world>) => void]> = [
    ["withdrawn", /withdrew/, (w) => void w.coordination.withdraw(w.project, w.coordination.view(w.project).version)],
    ["expired", /time has passed/, (w) => void (w.time.now = Number(w.db.prepare("SELECT max(until) AS at FROM team_coordination").get()!.at))],
    ["everything paused", /paused/, (w) => void w.runs.pauseAll()],
  ];
  for (const [what, says, stop] of stops) {
    const { w, a, b } = await three();
    assert.deepEqual(await w.propose("alpha:l1", a.run, a.scope, [planTask("before")]), { ok: true, state: "received" });
    stop(w);
    if (what !== "everything paused") assert.deepEqual(await w.propose("alpha:l2", b.run, b.scope, [planTask("after")]), { ok: true, state: "received" });
    for (const { id } of w.db.prepare("SELECT id FROM team_plans WHERE state = 'proposed'").all()) {
      const read = await w.call("alpha:coord", "team_coordinate", { plan: id });
      assert.equal(read.stands, false, what);
      for (const plan of read.plans as Array<Record<string, any>>) {
        assert.deepEqual([plan.mayDecide, "tasks" in plan], [false, false], what);
        assert.match(plan.why, says);
      }
      assert.doesNotMatch(JSON.stringify(read), /Task (before|after)/, what);
    }
  }
});

test("a plan the owner rewrote is the owner's to decide: the coordinator neither reads nor approves it", async () => {
  const { w, a } = await three();
  assert.deepEqual(await w.propose("alpha:l1", a.run, a.scope, [planTask("parse")]), { ok: true, state: "received" });
  const waiting = w.waiting(a.run.id);
  const edited = w.plans.edit(waiting.id, waiting.revision, { ...waiting.proposal, tasks: [planTask("owners")] });
  const [plan] = (await w.reading()).plans as Array<Record<string, any>>;
  assert.deepEqual([plan.plan, plan.mayDecide, "tasks" in plan], [edited.id, false, false]);
  assert.match(plan.why, /owner wrote/);
  assert.equal(refusedAs(await w.act("approve-plan", { plan: edited.id, seen: { plan: edited.revision } })), "owners-plan");
  assert.equal(w.plans.approve(edited.id, edited.revision).state, "approved");
});

test("a reading stays short whatever the plans hold: one that doesn't fit is read by its id, whole", async () => {
  const { w, a, b } = await three();
  const long = Array.from({ length: 12 }, (_, i) => planTask(`t${i}`, { objective: "Much to do. ".repeat(160).trim() }));
  assert.deepEqual(await w.propose("alpha:l1", a.run, a.scope, long), { ok: true, state: "received" });
  assert.deepEqual(await w.propose("alpha:l2", b.run, b.scope, [planTask("ship")]), { ok: true, state: "received" });
  const read = async (args: Record<string, unknown> = {}) => {
    const answer = await w.call("alpha:coord", "team_coordinate", args);
    return { size: JSON.stringify(answer).length, plans: new Map((answer.plans as Array<Record<string, any>>).map((p) => [p.run as string, p])) };
  };
  const short = await read();
  assert.ok(short.size < 20_000, String(short.size));
  const [first, second] = [short.plans.get(a.run.id)!, short.plans.get(b.run.id)!];
  assert.deepEqual([first.mayDecide, "tasks" in first], [true, false]);
  assert.match(first.unread, /Call team_coordinate with its id as plan/);
  assert.equal(second.tasks.length, 1, "one that fits is shown whatever came before it");
  const whole = await read({ plan: first.plan });
  assert.equal(whole.plans.get(a.run.id)!.tasks.length, 12);
  assert.equal(whole.plans.get(a.run.id)!.tasks[11].objective, long[11].objective);
});

test("approval and judgment stay apart in both orders", async () => {
  const { w, a, b, c } = await three();
  // Auth's leader proposes a plan. The coordinator has no part in Auth, so it may decide it.
  assert.deepEqual(await w.propose("alpha:l1", a.run, a.scope, [planTask("parse"), planTask("store", { dependencies: ["parse"] })]), {
    ok: true,
    state: "received",
  });
  const plan = w.waiting(a.run.id);
  const read = await w.reading();
  assert.deepEqual(
    (read.plans as Array<Record<string, unknown>>).map((p) => [p.plan, p.revision, p.workstream, p.mayDecide]),
    [[plan.id, 1, a.scope, true]],
  );
  // Exactly the revision it read.
  assert.equal(refusedAs(await w.act("approve-plan", { plan: plan.id, seen: { plan: 2 } })), "plan-changed");
  const approved = await w.act("approve-plan", { plan: plan.id, request: "approve-auth", seen: { plan: 1 } });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(w.plans.plan(plan.id)!.state, "approved");
  assert.equal(w.count("SELECT count(*) AS n FROM team_run_tasks WHERE run = ?", a.run.id), 2);
  // Nothing of it is recorded as the owner's.
  const event = w.db.prepare("SELECT actor, detail FROM team_run_events WHERE run = ? AND action = 'plan-approve'").get(a.run.id) as {
    actor: string;
    detail: string;
  };
  assert.equal(event.actor, "engine");
  assert.equal(JSON.parse(event.detail).coordination, "approve-auth");
  const task = w.db.prepare("SELECT task FROM team_run_tasks WHERE run = ? ORDER BY position LIMIT 1").get(a.run.id) as { task: string };
  assert.equal(w.plans.agentText(task.task)?.approvedBy, "delegated");
  assert.equal(
    w.count(
      "SELECT count(*) AS n FROM audit_log WHERE action = 'task-create' AND subject = ? AND json_extract(actor, '$.component') = 'team-coordination'",
      task.task,
    ),
    1,
  );
  // Who approved can't take part in that workstream, whatever path asks: as its leader, a named worker or reviewer,
  // a holder, a reviewer, or the session an offer is made to.
  const barred = /takes no other part in that workstream/;
  assert.throws(() => w.runs.setAgent(task.task, "alpha:coord"), barred);
  assert.throws(() => w.runs.setReviewer(task.task, "alpha:coord"), barred);
  for (const table of ["work_claims", "work_offers", "work_reviews"])
    assert.throws(() => w.db.prepare(`INSERT INTO ${table}(id, task, session) VALUES ('x', ?, 'alpha:coord')`).run(task.task), barred, table);
  await assert.rejects(
    async () =>
      w.claims.applyScope(
        w.claims.previewScope({ kind: "grant", project: w.project, scope: a.scope, role: ROLE.lead, session: "alpha:coord", epoch: w.target(a.scope).epoch })
          .token,
      ),
    (error: Error) => error instanceof ClaimError && error.code === "apart",
  );
  // The owner's page is answered a refusal it can show, not a storage error.
  assert.equal(
    code(() => w.runs.setReviewer(task.task, "alpha:coord")),
    "apart",
  );
  assert.equal(w.runs.run(a.run.id)!.leaderSession, "alpha:l1", "the run's leader is as it was");
  // The bar is on the workstream: it holds for a later run there, and for no other workstream.
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_approvals WHERE workstream = ? AND session = 'alpha:coord'", a.scope), 1);
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_approvals WHERE workstream = ?", b.scope), 0);
  // Who takes part can't approve: a plan that names the coordinator, and a workstream it has a part in.
  assert.deepEqual(await w.propose("alpha:l2", b.run, b.scope, [planTask("ship", { reviewer: "alpha:coord" })]), { ok: true, state: "received" });
  const named = w.waiting(b.run.id);
  assert.equal(refusedAs(await w.act("approve-plan", { plan: named.id, seen: { plan: named.revision } })), "apart");
  assert.equal(w.plans.plan(named.id)!.state, "proposed");
  assert.equal(((await w.reading()).plans as Array<Record<string, unknown>>).find((p) => p.plan === named.id)?.mayDecide, false);
  // A paused run's plan waits for the owner.
  assert.deepEqual(await w.propose("beta:l3", c.run, c.scope), { ok: true, state: "received" });
  const paused = w.waiting(c.run.id);
  w.runs.pause(c.run.id);
  assert.equal(refusedAs(await w.act("approve-plan", { plan: paused.id, seen: { plan: paused.revision } })), "run-paused");
  // The owner still approves any of them, as before.
  w.runs.resume(c.run.id);
  assert.equal(w.plans.approve(paused.id, paused.revision).state, "approved");
  const owners = w.db.prepare("SELECT actor FROM team_run_events WHERE run = ? AND action = 'plan-approve'").get(c.run.id) as { actor: string };
  assert.equal(owners.actor, "owner");
});

test("one dependency edge and nothing else of a task, approved with the revision it makes", async () => {
  const { w, a, b } = await three();
  await w.propose("alpha:l1", a.run, a.scope, [planTask("parse"), planTask("store")]);
  await w.propose("alpha:l2", b.run, b.scope, [planTask("ship")]);
  for (const run of [a.run.id, b.run.id]) w.plans.approve(w.waiting(run).id, 1);
  const idOf = (run: string, key: string) => (w.db.prepare("SELECT task FROM team_run_tasks WHERE run = ? AND key = ?").get(run, key) as { task: string }).task;
  const store = idOf(a.run.id, "store");
  const ship = idOf(b.run.id, "ship");
  const seen = () => ({ tasks: { [ship]: w.state.task(ship)!.revision, [store]: w.state.task(store)!.revision } });
  // The offers a plan's approval made are open: such a task is the owner's to change.
  const open = w.count("SELECT count(*) AS n FROM work_offers WHERE task IN (?, ?) AND state IN ('held', 'pending')", ship, store);
  if (open > 0) {
    assert.equal(refusedAs(await w.act("dependency", { task: ship, on: store, change: "add", seen: seen() })), "busy");
    w.db
      .prepare("UPDATE work_offers SET state = 'withdrawn', reason = 'test', ended_at = ? WHERE task IN (?, ?) AND state IN ('held', 'pending')")
      .run(w.time.now, ship, store);
  }
  const before = w.state.task(ship)!;
  assert.equal(
    refusedAs(await w.act("dependency", { task: ship, on: store, change: "add", seen: { tasks: { [ship]: before.revision - 1, [store]: 1 } } })),
    "stale",
  );
  assert.equal(refusedAs(await w.act("dependency", { task: ship, on: store, change: "remove", seen: seen() })), "unchanged");
  assert.equal(refusedAs(await w.act("dependency", { task: ship, on: ship, change: "add", seen: seen() })), "invalid");
  const added = await w.act("dependency", { task: ship, on: store, change: "add", seen: seen() });
  assert.equal(added.ok, true, JSON.stringify(added));
  const after = w.state.task(ship)!;
  assert.deepEqual(after.dependencies, [store]);
  assert.equal(after.revision, before.revision + 1);
  // Nothing else of the task changed, and it doesn't wait for the owner because of the edge.
  const { revision: _r, updatedAt: _u, dependencies: _d, ...rest } = after;
  const { revision: _r0, updatedAt: _u0, dependencies: _d0, ...was } = before;
  assert.deepEqual(rest, was);
  assert.equal((w.db.prepare("SELECT revision FROM team_run_tasks WHERE task = ?").get(ship) as { revision: number }).revision, after.revision);
  const approval = w.db.prepare("SELECT actor FROM team_run_events WHERE run = ? AND action = 'approve-task'").get(b.run.id) as { actor: string };
  assert.equal(approval.actor, "engine");
  assert.equal(
    w.count(
      "SELECT count(*) AS n FROM audit_log WHERE action = 'task-update' AND subject = ? AND json_extract(actor, '$.component') = 'team-coordination'",
      ship,
    ),
    1,
  );
  // A cycle is refused by the task store's own check, and removing the edge puts the list back.
  assert.equal(refusedAs(await w.act("dependency", { task: store, on: ship, change: "add", seen: seen() })), "invalid");
  assert.equal((await w.act("dependency", { task: ship, on: store, change: "remove", seen: seen() })).ok, true);
  assert.deepEqual(w.state.task(ship)!.dependencies, []);
});

test("the coordinator creates a workstream only with that power, and what it creates is in scope for that revision alone", async () => {
  const { w, a } = await three();
  const created = await w.act("create-workstream", { name: "Search" });
  assert.equal(created.ok, true, JSON.stringify(created));
  const search = created.workstream as string;
  const authority = w.coordination.view(w.project).authority!;
  assert.deepEqual(
    authority.scope.find((s) => s.workstream === search),
    { workstream: search, name: "Search", created: true },
  );
  // The same name again is the owner's own refusal, in its words.
  assert.equal(refusedAs(await w.act("create-workstream", { name: "Search" })), "name-taken");
  // Recorded as the engine's, never the owner's.
  assert.equal(
    w.count(
      "SELECT count(*) AS n FROM audit_log WHERE action = 'workstream-create' AND subject = ? AND json_extract(actor, '$.component') = 'team-coordination'",
      search,
    ),
    1,
  );
  // It can name its leader and start its run there, funded from a run in scope.
  const named = await w.act("name-leader", { workstream: search, session: "beta:l4", seen: { epoch: w.target(search).epoch, ends: [] } });
  assert.equal(named.ok, true, JSON.stringify(named));
  const started = await w.act("start-run", {
    workstream: search,
    leader: w.target(search).designation,
    goal: "Make search fast.",
    from: a.run.id,
    turns: 3,
    seen: { turns: w.runs.turnsRevision(w.project), epoch: w.target(search).epoch },
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(w.runs.turnsAuthorized(w.project), 30);
  // The goal of a run the coordinator starts is the coordinator's words, by the run's own start record: the page's
  // read of the run says so and its leader is told so. A run the owner started stays the owner's.
  assert.equal(w.runs.record(started.run as string).goalBy, "delegated");
  assert.equal(w.runs.record(a.run.id).goalBy, "owner");
  assert.deepEqual(
    [w.plans.leaderView(w.project, "beta:l4", () => true), w.plans.leaderView(w.project, "alpha:l1", () => true)].map((v) => [v?.goal, v?.goalBy]),
    [
      ["Make search fast.", "delegated"],
      [w.runs.run(a.run.id)?.goal, "owner"],
    ],
  );
  // A new revision that doesn't list it leaves it outside.
  w.grant([a.scope], ALL);
  assert.equal(refusedAs(await w.act("set-order", { workstreams: [search, a.scope], seen: { order: 0 } })), "outside-authority");
  // A workstream the owner creates later is outside until a revision lists it.
  const later = w.stream("Later");
  assert.equal(refusedAs(await w.act("set-order", { workstreams: [later], seen: { order: 0 } })), "outside-authority");
  // Whose words a goal is doesn't change when the run ends, when its leader is replaced or when the coordinator is removed.
  w.runs.stop(started.run as string);
  w.runs.stop(a.run.id);
  w.claims.removeDesignation(w.coordination.view(w.project).coordinator!.designation);
  assert.deepEqual(
    [started.run as string, a.run.id].map((run) => [w.runs.run(run)?.state, w.runs.record(run).goalBy]),
    [
      ["ended", "delegated"],
      ["ended", "owner"],
    ],
  );
});

test("the order is versioned: two edits from one reading can't both win, with or without an admission between them", async () => {
  const { w, a, b, c } = await three({ priority: {} });
  const read = await w.reading();
  assert.deepEqual(read.order, { revision: 0, workstreams: [] });
  const first = await w.act("set-order", { workstreams: [a.scope, b.scope, c.scope], seen: { order: 0 } });
  assert.deepEqual([first.ok, first.order], [true, 1]);
  assert.equal(refusedAs(await w.act("set-order", { workstreams: [c.scope, b.scope, a.scope], seen: { order: 0 } })), "stale");
  assert.deepEqual((await w.reading()).order, { revision: 1, workstreams: [a.scope, b.scope, c.scope] });
  assert.equal(refusedAs(await w.act("set-order", { workstreams: [a.scope, b.scope, c.scope], seen: { order: 1 } })), "unchanged");
  assert.equal(refusedAs(await w.act("set-order", { workstreams: [a.scope, a.scope], seen: { order: 1 } })), "invalid");
  const second = await w.act("set-order", { workstreams: [a.scope, c.scope, b.scope], seen: { order: 1 } });
  assert.equal(second.order, 2);
  // An edit never moves the rotation: storage refuses one that would.
  const row = w.db.prepare("SELECT rotation_from FROM team_priorities WHERE project = ?").get(w.project) as { rotation_from: number };
  assert.throws(
    () =>
      w.db
        .prepare("UPDATE team_priorities SET workstreams = '[]', revision = revision + 1, rotation_from = ? WHERE project = ?")
        .run(row.rotation_from + 5, w.project),
    /never moves its rotation/,
  );
  // It changes no limit and no task.
  assert.deepEqual(limits(w, a, b, c), [10, 10, 10]);
});

test("pause has three scopes: one workstream, every run of this project as the page listed them, and everything", async () => {
  const { w, a, b, c } = await three();
  const all = [a.run.id, b.run.id, c.run.id];
  const states = () => all.map((id) => w.runs.run(id)!.state);
  w.runs.pause(b.run.id);
  assert.deepEqual(states(), ["running", "paused", "running"]);
  // The list the page showed is no longer the project's: nothing is paused unseen.
  assert.equal(
    code(() => w.runs.pauseProject(w.project, [a.run.id, b.run.id])),
    "stale",
  );
  assert.deepEqual(states(), ["running", "paused", "running"]);
  assert.deepEqual(
    w.runs.pauseProject(w.project, all).map((r) => r.state),
    ["paused", "paused", "paused"],
  );
  // Resuming the project resumes each, and each run's own history says which scope it was.
  assert.deepEqual(
    w.runs.resumeProject(w.project, all).map((r) => r.state),
    ["running", "running", "running"],
  );
  const scoped = w.db.prepare("SELECT count(*) AS n FROM team_run_events WHERE action = 'pause' AND json_extract(detail, '$.project') = 1").get() as {
    n: number;
  };
  assert.equal(Number(scoped.n), 2);
  // Pause all is for every project, and leaves each run's own state alone.
  assert.equal(w.runs.pauseAll().paused, true);
  assert.deepEqual(states(), ["running", "running", "running"]);
  w.runs.resumeAll();
});

test("after a restart the authority, its acts and its bars are what they were, and a request made before it answers the same", async (t) => {
  const dir = join(root, `restart-${++made}`);
  const file = join(dir, "ledger.db");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });
  const w1 = coordinationWorld(dir, { file });
  const a = await w1.workstream("Auth", "alpha:l1", 10);
  const b = await w1.workstream("Mobile", "alpha:l2", 10);
  await w1.appoint();
  w1.grant([a.scope, b.scope], ALL);
  const args = {
    act: "move-turns",
    request: "before-restart",
    reason: "Mobile is ahead.",
    seen: { authority: 1, turns: w1.runs.turnsRevision(w1.project) },
    from: a.run.id,
    to: b.run.id,
    turns: 2,
  };
  const first = await w1.call("alpha:coord", "team_coordinate", args);
  assert.equal(first.ok, true);
  await w1.propose("alpha:l1", a.run, a.scope);
  const plan = w1.waiting(a.run.id);
  assert.equal((await w1.act("approve-plan", { plan: plan.id, seen: { plan: 1 } })).ok, true);
  w1.db.close();
  // The engine again, on the same ledger.
  const w2 = coordinationWorld(dir, { file });
  t.after(() => w2.db.close());
  const view = w2.coordination.view(w2.project);
  assert.deepEqual([view.stands, view.authority?.revision, view.actsUsed, view.acts.map((x) => x.kind)], [true, 1, 2, ["approve-plan", "move-turns"]]);
  assert.deepEqual([w2.runs.run(a.run.id)!.turnLimit, w2.runs.run(b.run.id)!.turnLimit], [8, 12]);
  // The request it made before the restart answers what was recorded, and moves nothing again.
  const again = await w2.call("alpha:coord", "team_coordinate", args);
  assert.deepEqual([again.ok, again.repeated, again.act], [true, true, first.act]);
  assert.deepEqual([w2.runs.run(a.run.id)!.turnLimit, w2.runs.run(b.run.id)!.turnLimit], [8, 12]);
  // What it read before the restart is stale now only if something changed: a move from that old reading is refused.
  assert.equal(refusedAs(await w2.act("move-turns", { from: a.run.id, to: b.run.id, turns: 1, seen: { turns: args.seen.turns } })), "stale");
  // The bar it earned stands.
  const task = w2.db.prepare("SELECT task FROM team_run_tasks WHERE run = ?").get(a.run.id) as { task: string };
  assert.throws(() => w2.runs.setAgent(task.task, "alpha:coord"), /takes no other part in that workstream/);
});

test("many workstreams with separate leaders and budgets: the coordinator's reading is exact and its moves keep every total", async () => {
  const sessions = ["alpha:coord", ...Array.from({ length: 24 }, (_, i) => `${i % 2 ? "beta" : "alpha"}:lead${i}`)];
  const w = world({ sessions });
  const made = [];
  for (let i = 0; i < 24; i++) made.push(await w.workstream(`Stream ${i}`, sessions[i + 1], 10 + i));
  await w.appoint();
  w.grant(
    made.map((m) => m.scope),
    { turns: {}, priority: {} },
    { actsMax: 200 },
  );
  const total = w.runs.turnsAuthorized(w.project);
  const read = await w.reading();
  const streams = read.workstreams as Array<{ workstream: string; run: { run: string; limit: number; used: number }; leaders: Array<{ session: string }> }>;
  assert.equal(streams.length, 24);
  assert.deepEqual(
    streams.map((s) => [s.run.limit, s.leaders.map((l) => l.session)]),
    made.map((m, i) => [10 + i, [m.leader]]),
  );
  // A ring of moves: each run gives one turn to the next.
  for (let i = 0; i < 24; i++) {
    const moved = await w.act("move-turns", {
      from: made[i].run.id,
      to: made[(i + 1) % 24].run.id,
      turns: 1,
      seen: { turns: w.runs.turnsRevision(w.project) },
    });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(w.runs.turnsAuthorized(w.project), total);
  }
  assert.deepEqual(
    made.map((m) => w.runs.run(m.run.id)!.turnLimit),
    made.map((_, i) => 10 + i),
  );
  assert.equal(w.coordination.view(w.project).actsUsed, 24);
});

void codeOf;

// ---- checkpoint 2 of the independent review: one test for each finding, as it was reproduced ----

test("a form opened before a withdrawal can't put the authority back, and a fresh one can", async () => {
  const { w, a } = await three({ turns: {} });
  // Two windows read the same view.
  const shown = w.coordination.view(w.project);
  assert.deepEqual([shown.authority?.revision, shown.version, shown.stands], [1, 1, true]);
  const form = { designation: shown.coordinator!.designation, objective: "Again.", scope: [a.scope], powers: { turns: {} }, minutes: 60 };
  // One withdraws. The other then saves its form over what it was shown.
  const withdrawn = w.coordination.withdraw(w.project, shown.version);
  assert.deepEqual([withdrawn.why, withdrawn.authority?.revision, withdrawn.version], ["withdrawn", 1, 2]);
  assert.equal(
    code(() => w.coordination.grant(w.project, { ...form, expected: shown.version })),
    "stale",
  );
  assert.deepEqual([w.coordination.view(w.project).stands, w.count("SELECT count(*) AS n FROM team_coordination")], [false, 1]);
  // A withdrawal over a version that was withdrawn already is stale too: nothing is withdrawn twice.
  assert.equal(
    code(() => w.coordination.withdraw(w.project, shown.version)),
    "stale",
  );
  // The owner reads it again and writes one on purpose.
  const again = w.coordination.grant(w.project, { ...form, expected: w.coordination.view(w.project).version });
  assert.deepEqual([again.stands, again.authority?.revision, again.version], [true, 2, 3]);
});

test("an act that is still being decided when the authority's time passes is undone whole, a named leader included", async () => {
  const { w, a, b } = await three({ turns: {}, leaders: ALL.leaders });
  w.grant([a.scope, b.scope], { turns: {}, leaders: ALL.leaders }, { minutes: 5 });
  // The engine's time passes the authority's end while the act writes: after the debit of a move, and after a leader's grant.
  w.db.function("time_passes", () => {
    w.time.now += 10 * 60_000;
    return 0;
  });
  w.db.exec("CREATE TEMP TRIGGER late_move AFTER UPDATE OF turn_limit ON main.team_runs BEGIN SELECT time_passes(); END");
  const moved = await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 2, seen: { turns: w.runs.turnsRevision(w.project) } });
  assert.equal(refusedAs(moved), "no-authority", JSON.stringify(moved));
  assert.deepEqual(limits(w, a, b), [10, 10], "the debit was undone with the act");
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_acts WHERE project = ?", w.project), 0);
  w.db.exec("DROP TRIGGER late_move");
  // A new authority, and the same for a leader named under it.
  w.grant([a.scope, b.scope], { turns: {}, leaders: ALL.leaders }, { minutes: 5 });
  const before = w.target(a.scope);
  w.db.exec("CREATE TEMP TRIGGER late_leader AFTER INSERT ON main.work_designations BEGIN SELECT time_passes(); END");
  const named = await w.act("name-leader", { workstream: a.scope, session: "beta:spare", seen: { epoch: before.epoch, ends: [before.designation] } });
  assert.equal(refusedAs(named), "no-authority", JSON.stringify(named));
  w.db.exec("DROP TRIGGER late_leader");
  assert.deepEqual(w.target(a.scope), before, "the leader is who it was");
  assert.equal(w.runs.run(a.run.id)!.leaderSession, "alpha:l1");
  assert.equal(w.count("SELECT count(*) AS n FROM work_designations WHERE session = 'beta:spare'"), 0);
});

test("an authority that covers no workstream yet is still for one folder: what it creates and names later is refused elsewhere", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  await w.appoint();
  w.grant([], { workstreams: {}, leaders: ALL.leaders });
  assert.equal((w.db.prepare("SELECT identity FROM team_coordination WHERE project = ?").get(w.project) as { identity: string }).identity, "root-identity");
  const created = await w.act("create-workstream", { name: "Search" });
  assert.equal(created.ok, true, JSON.stringify(created));
  const search = created.workstream as string;
  // The project's folder is another one now.
  w.world.identity = "replacement";
  assert.deepEqual([w.coordination.view(w.project).stands, w.coordination.view(w.project).why], [false, "folder-changed"]);
  assert.equal(refusedAs(await w.act("create-workstream", { name: "Billing" })), "no-authority");
  assert.equal(
    refusedAs(await w.act("name-leader", { workstream: search, session: "beta:l4", seen: { epoch: w.target(search).epoch, ends: [] } })),
    "no-authority",
  );
  assert.equal(w.count("SELECT count(*) AS n FROM workstreams WHERE name = 'Billing'"), 0);
  assert.equal(w.target(search).session ?? null, null);
  // Back in the folder it was written for, it stands again. Storage refuses an authority with no folder identity.
  w.world.identity = "root-identity";
  assert.equal(w.coordination.view(w.project).stands, true);
  assert.throws(
    () =>
      w.db
        .prepare(
          `INSERT INTO team_coordination(project, revision, designation, objective, identity, scope, powers, written_at, until, acts_max)
           SELECT project, revision + 1, designation, objective, '', scope, powers, written_at, until, acts_max FROM team_coordination`,
        )
        .run(),
    /CHECK constraint failed/,
  );
  void a;
});

test("a dependency is only ever an edge between two runs: inside one run it is that run's plan, which the coordinator approves no edit of", async () => {
  const { w, a } = await three({ dependencies: {} });
  await w.propose("alpha:l1", a.run, a.scope, [planTask("parse"), planTask("store", { dependencies: ["parse"] })]);
  w.plans.approve(w.waiting(a.run.id).id, 1);
  const idOf = (key: string) => (w.db.prepare("SELECT task FROM team_run_tasks WHERE run = ? AND key = ?").get(a.run.id, key) as { task: string }).task;
  const [parse, store] = [idOf("parse"), idOf("store")];
  w.db.prepare("UPDATE work_offers SET state = 'withdrawn', reason = 'test', ended_at = ? WHERE state IN ('held', 'pending')").run(w.time.now);
  const before = w.state.task(store)!;
  assert.deepEqual(before.dependencies, [parse]);
  const seen = () => ({ tasks: { [parse]: w.state.task(parse)!.revision, [store]: w.state.task(store)!.revision } });
  // Removing the prerequisite the owner approved, and adding one the other way: both inside one run.
  assert.equal(refusedAs(await w.act("dependency", { task: store, on: parse, change: "remove", seen: seen() })), "outside-authority");
  assert.equal(refusedAs(await w.act("dependency", { task: parse, on: store, change: "add", seen: seen() })), "outside-authority");
  assert.deepEqual(w.state.task(store), before, "the task is as the owner approved it");
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_acts WHERE project = ?", w.project), 0);
});

test("a run is started only for a leader whose session is open now, and its donor keeps its turns otherwise", async () => {
  const { w, a } = await three({ workstreams: {}, leaders: ALL.leaders, turns: {} });
  const search = w.stream("Search");
  w.grant([a.scope, search], { workstreams: {}, leaders: ALL.leaders, turns: {} });
  const named = await w.act("name-leader", { workstream: search, session: "beta:l4", seen: { epoch: w.target(search).epoch, ends: [] } });
  assert.equal(named.ok, true, JSON.stringify(named));
  const start = () =>
    w.act("start-run", {
      workstream: search,
      leader: w.target(search).designation,
      goal: "Make search fast.",
      from: a.run.id,
      turns: 3,
      seen: { turns: w.runs.turnsRevision(w.project), epoch: w.target(search).epoch },
    });
  const untouched = () => [limits(w, a), w.count("SELECT count(*) AS n FROM team_runs WHERE leader_scope = ?", search), w.runs.turnsAuthorized(w.project)];
  const was = untouched();
  // The leader's session closed after it was named.
  w.world.closed.add("beta:l4");
  assert.equal(refusedAs(await start()), "session-ineligible");
  assert.deepEqual(untouched(), was);
  // Open again, it leads the run, funded by exactly the turns named.
  w.world.closed.delete("beta:l4");
  const started = await start();
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.deepEqual([limits(w, a), w.runs.run(started.run as string)!.turnLimit, w.runs.turnsAuthorized(w.project)], [[7], 3, was[2]]);
});

test("who approved a workstream's plan is given no role for it afterwards, also when no run is open there", async () => {
  const { w, a } = await three();
  await w.propose("alpha:l1", a.run, a.scope);
  const plan = w.waiting(a.run.id);
  assert.equal((await w.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } })).ok, true);
  // No run is open in Auth any more, so no run's own bar is asked.
  w.runs.stop(a.run.id);
  const before = w.target(a.scope);
  await assert.rejects(
    () => w.lead(a.scope, "alpha:coord"),
    (error: Error) => error instanceof ClaimError && error.code === "apart",
  );
  assert.deepEqual(w.target(a.scope), before);
  assert.equal(w.count("SELECT count(*) AS n FROM work_designations WHERE session = 'alpha:coord' AND scope = ?", a.scope), 0);
  assert.throws(
    () =>
      w.db
        .prepare(
          `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at, scope, scope_identity)
           SELECT 'by-hand', project, 'alpha:coord', integration, role, label, schema, actions, exclusive, 'ended', created_at, scope, scope_identity
             FROM work_designations WHERE id = ?`,
        )
        .run(before.designation),
    /takes no other part in that workstream/,
  );
});

test("a later plan that names who approved one for the workstream is known to conflict, by the owner's card and by the next coordinator", async () => {
  const { w, a } = await three();
  await w.propose("alpha:l1", a.run, a.scope);
  const first = w.waiting(a.run.id);
  assert.equal((await w.act("approve-plan", { plan: first.id, seen: { plan: first.revision } })).ok, true);
  w.runs.stop(a.run.id);
  // Another session is the coordinator now. The one before it is an ordinary session again, but not for this workstream.
  await w.appoint("beta:spare");
  w.grant([a.scope], { plans: { claimsWithoutAsking: true } });
  const run = w.begin(a.scope, 5);
  for (const named of ["agent", "reviewer"] as const) {
    await w.propose("alpha:l1", run, a.scope, [planTask("again", { [named]: "alpha:coord" })]);
    const plan = w.waiting(run.id);
    const card = await w.plans.card(plan.id);
    assert.deepEqual([card!.approvable, card!.conflicts.map((c) => [c.code, c.key])], [false, [["apart", "again"]]], named);
    assert.throws(
      () => w.plans.approve(plan.id, plan.revision),
      (error: Error) => error instanceof ClaimError && error.code === "plan-conflict",
    );
    // The next coordinator is told that something stands in the way, and not who or what.
    const [read] = (await w.reading("beta:spare")).plans as Array<Record<string, any>>;
    assert.deepEqual([read.plan, read.mayDecide, "tasks" in read], [plan.id, false, false], named);
    assert.doesNotMatch(JSON.stringify(read), /alpha:coord/);
    assert.equal(refusedAs(await w.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } }, "beta:spare")), "plan-conflict");
    assert.equal(w.plans.plan(plan.id)!.state, "proposed");
  }
  // A plan that names somebody else is its to approve.
  await w.propose("alpha:l1", run, a.scope, [planTask("again")]);
  const plan = w.waiting(run.id);
  assert.equal((await w.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } }, "beta:spare")).ok, true);
});

test("who has or had a role for a workstream can't approve its plan, also before any run of it was led", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const docs = w.stream("Docs");
  await w.appoint();
  // The owner made the coordinator the leader of Docs for a while, then somebody else. No run was open meanwhile.
  await w.lead(docs, "alpha:coord");
  await w.lead(docs, "beta:l3");
  const run = w.begin(docs, 5);
  w.grant([a.scope, docs], { plans: { claimsWithoutAsking: true } });
  await w.propose("beta:l3", run, docs);
  const plan = w.waiting(run.id);
  assert.equal(((await w.reading()).plans as Array<Record<string, unknown>>).find((p) => p.plan === plan.id)?.mayDecide, false);
  assert.equal(refusedAs(await w.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } })), "apart");
  assert.equal(w.plans.plan(plan.id)!.state, "proposed");
});

test("a past role for a workstream bars approving its plan for good: housekeeping removes the old designation, and not that fact", async () => {
  const DAY = 86_400_000;
  // The owner made the coordinator the leader of Docs for a while (or never did), then somebody else. No run was open
  // meanwhile. Then `days` pass, a run begins, an authority is written and the leader proposes a plan.
  const after = async (hadRole: boolean, days: number) => {
    const w = world();
    const a = await w.workstream("Auth", "alpha:l1", 10);
    const docs = w.stream("Docs");
    await w.appoint();
    if (hadRole) await w.lead(docs, "alpha:coord");
    await w.lead(docs, "beta:l3");
    w.time.now += days * DAY;
    const run = w.begin(docs, 5);
    w.grant([a.scope, docs], { plans: { claimsWithoutAsking: true } });
    await w.propose("beta:l3", run, docs);
    const plan = w.waiting(run.id);
    const ended = () => w.count("SELECT count(*) AS n FROM work_designations WHERE scope = ? AND session = 'alpha:coord'", docs);
    const mayDecide = async () => ((await w.reading()).plans as Array<Record<string, unknown>>).find((p) => p.plan === plan.id)?.mayDecide;
    const approve = () => w.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } });
    return { w, docs, run, plan, ended, mayDecide, approve };
  };

  // Past retention: the ended designation is unlinked (no run, no task names it), so housekeeping removes its row.
  const old = await after(true, 91);
  assert.equal(old.ended(), 1);
  assert.equal(await old.mayDecide(), false);
  old.w.claims.sweep();
  assert.equal(old.ended(), 0, "ordinary retention still removes the designation itself");
  assert.equal(old.w.count("SELECT count(*) AS n FROM team_coordination_parts WHERE workstream = ? AND session = 'alpha:coord'", old.docs), 1);
  // The same authority, session, plan and revision, asked again: still not this session's to approve.
  assert.equal(await old.mayDecide(), false);
  assert.equal(refusedAs(await old.approve()), "apart");
  assert.equal(old.w.plans.plan(old.plan.id)!.state, "proposed");
  assert.equal(old.w.count("SELECT count(*) AS n FROM team_run_tasks WHERE run = ?", old.run.id), 0, "no task was created");
  // Storage holds the same by itself, whoever writes, and keeps the fact as it was recorded.
  assert.throws(
    () =>
      old.w.db
        .prepare("INSERT INTO team_coordination_approvals(project, workstream, session, run, plan, act, at) VALUES (?, ?, 'alpha:coord', ?, ?, 1, ?)")
        .run(old.w.project, old.docs, old.run.id, old.plan.id, old.w.time.now),
    /takes no other part in that workstream/,
  );
  assert.throws(() => old.w.db.prepare("DELETE FROM team_coordination_parts").run(), /kept as it was recorded/);
  assert.throws(() => old.w.db.prepare("UPDATE team_coordination_parts SET session = 'x:other'").run(), /kept as it was recorded/);

  // Before retention is over nothing was removed, and the answer is the same.
  const recent = await after(true, 89);
  recent.w.claims.sweep();
  assert.equal(recent.ended(), 1);
  assert.equal(await recent.mayDecide(), false);
  assert.equal(refusedAs(await recent.approve()), "apart");

  // A coordinator that never had a part in the workstream approves the same plan, before a sweep and after one.
  const never = await after(false, 91);
  never.w.claims.sweep();
  assert.equal(never.w.count("SELECT count(*) AS n FROM team_coordination_parts WHERE workstream = ? AND session = 'alpha:coord'", never.docs), 0);
  assert.equal(await never.mayDecide(), true);
  const approved = await never.approve();
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(never.w.plans.plan(never.plan.id)!.state, "approved");
});

test("an ended coordinator's role is kept with the authority that names it: housekeeping and the board go on past retention, and a role no authority names is removed as before", async () => {
  const DAY = 86_400_000;
  type World = ReturnType<typeof world>;
  const kept = (w: World, designation: string) => w.count("SELECT count(*) AS n FROM work_designations WHERE id = ?", designation);
  const ends: Record<string, (w: World, designation: string) => unknown> = {
    "the owner removed it": (w, designation) => w.claims.removeDesignation(designation),
    "its session was revoked": (w) => w.access.revoke({ kind: "session", agent: "alpha", sessionId: "coord" }, "the owner revoked it", w.time.now),
  };
  for (const [how, end] of Object.entries(ends)) {
    const w = world();
    const a = await w.workstream("Auth", "alpha:l1", 10);
    const coordinator = await w.appoint();
    w.grant([a.scope], { turns: {} });
    end(w, coordinator);
    assert.deepEqual(w.db.prepare("SELECT state FROM work_designations WHERE id = ?").get(coordinator)?.state, "ended", how);
    // Day 89, then 91 and 92: before retention is over and after it, the sweep and every reader that sweeps go on.
    for (const days of [89, 2, 1]) {
      w.time.now += days * DAY;
      w.claims.sweep();
      assert.equal(w.claims.board().tasks.length >= 0, true);
      assert.equal(w.claims.reviewsOf({ session: "alpha:l1" }).more, false);
      assert.equal(kept(w, coordinator), 1, `${how}: the role its authority names is still on record`);
    }
    // The authority is there as it was withdrawn, naming who it was for, and the ledger is whole.
    assert.equal(w.count("SELECT count(*) AS n FROM team_coordination WHERE designation = ? AND withdrawn_at IS NOT NULL", coordinator), 1);
    assert.deepEqual(w.db.prepare("PRAGMA foreign_key_check").all(), []);
    // The role is over all the same: nothing is decided under it, and the owner can appoint again.
    assert.equal(w.coordination.view(w.project).coordinator, null);
    if (how === "the owner removed it") assert.notEqual(await w.appoint(), coordinator);
  }

  // A coordinator that was never given an authority leaves a role nothing names: ordinary retention removes it.
  const w = world();
  await w.workstream("Auth", "alpha:l1", 10);
  const never = await w.appoint();
  w.claims.removeDesignation(never);
  w.time.now += 89 * DAY;
  w.claims.sweep();
  assert.equal(kept(w, never), 1);
  w.time.now += 2 * DAY;
  w.claims.sweep();
  assert.equal(kept(w, never), 0);
  assert.equal(w.claims.board().tasks.length >= 0, true);
});

test("the owner's routes: only the desktop app writes an authority, a browser reads, withdraws and moves turns by version", async (t) => {
  const { w, a, b } = await three({ turns: {} });
  w.coordination.withdraw(w.project, 1);
  const { base, server } = await serveWorkbench({
    db: w.db,
    dataDir: mkdtempSync(join(root, "http-")),
    workingState: w.state,
    workClaims: w.claims,
    teamRuns: w.runs,
    teamPlans: w.plans,
    teamCoordination: w.coordination,
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const send = async (path: string, body?: object, browser?: Record<string, string>) => {
    const init = body
      ? { method: "POST", headers: { origin: base, "content-type": "application/json", ...browser }, body: JSON.stringify(body) }
      : { headers: { ...browser } };
    const r = await fetch(base + path, browser ? init : wb(init));
    // biome-ignore lint/suspicious/noExplicitAny: each assertion reads the fields it names.
    return { status: r.status, body: (await r.json()) as any, headers: r.headers };
  };
  const { code: pairCode } = (await send("/api/v1/workbench/pair-codes", {})).body;
  const bind = "c".repeat(64);
  const pair = await send("/api/v1/workbench/pair", { code: pairCode, bind }, {});
  const browser = { cookie: pair.headers.get("set-cookie")!.split(";")[0]!, "x-workbench-bind": bind };
  const route = "/api/v1/working-state/coordination";
  const read = await send(`${route}?project=${encodeURIComponent(w.project)}`);
  assert.deepEqual([read.status, read.body.stands, read.body.why, read.body.authority?.revision, read.body.version], [200, false, "withdrawn", 1, 2]);
  assert.equal((await send(route)).status, 400);
  const authority = {
    designation: read.body.coordinator.designation,
    objective: "Keep both workstreams moving.",
    scope: [a.scope, b.scope],
    powers: { turns: {} },
    minutes: 30,
    expected: read.body.version,
  };
  // The revision that was shown before its withdrawal is a version that no longer stands.
  const early = await send(route, { action: "grant", project: w.project, authority: { ...authority, expected: 1 } });
  assert.deepEqual([early.status, early.body.code, w.coordination.view(w.project).stands], [409, "stale", false]);
  // A browser page can't write one, whatever it sends. The desktop app can, once, over what it was shown.
  const refused = await send(route, { action: "grant", project: w.project, authority }, browser);
  assert.equal(refused.status, 403);
  assert.equal(w.coordination.view(w.project).stands, false);
  const granted = await send(route, { action: "grant", project: w.project, authority });
  assert.deepEqual([granted.status, granted.body.result.stands, granted.body.result.authority.revision], [200, true, 2], JSON.stringify(granted.body));
  const again = await send(route, { action: "grant", project: w.project, authority });
  assert.deepEqual([again.status, again.body.code], [409, "stale"]);
  assert.deepEqual([(await send(route, { action: "grant", project: w.project, authority: { ...authority, expected: 3, powers: {} } })).status], [400]);
  assert.equal((await send(route, { action: "anything", project: w.project })).status, 400);
  // A browser reads it, with a stand-in where a session is one it was never told of, and can take authority away.
  const seenInBrowser = await send(`${route}?project=${encodeURIComponent(w.project)}`, undefined, browser);
  assert.deepEqual([seenInBrowser.status, seenInBrowser.body.stands], [200, true]);
  assert.equal(JSON.stringify(seenInBrowser.body).includes("alpha:coord"), false, "a browser isn't told a session it never saw");
  // The runs route gives the version a limit edit and a move must name.
  const runs = await send(`/api/v1/working-state/runs?project=${encodeURIComponent(w.project)}&scoped=1`);
  assert.deepEqual(runs.body.turns, { revision: w.runs.turnsRevision(w.project), authorized: 30 });
  const act = (body: object, as?: Record<string, string>) => send("/api/v1/working-state/runs", body, as);
  const unversioned = await act({ action: "limit", run: a.run.id, turnLimit: 12 });
  assert.equal(unversioned.status >= 400 && unversioned.status < 500, true, JSON.stringify(unversioned.body));
  const moved = await act({ action: "move-turns", project: w.project, from: a.run.id, to: b.run.id, turns: 3, revision: runs.body.turns.revision });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(limits(w, a, b), [7, 13]);
  const stale = await act({ action: "limit", run: a.run.id, turnLimit: 12, seen: { limit: 10, revision: runs.body.turns.revision } });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.deepEqual(limits(w, a, b), [7, 13]);
  const fresh = await act({ action: "limit", run: a.run.id, turnLimit: 12, seen: { limit: 7, revision: w.runs.turnsRevision(w.project) } });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  assert.equal(w.runs.turnsAuthorized(w.project), 35);
  // This project's runs, as listed. A list that isn't the project's now pauses nothing.
  const wrong = await act({ action: "pause-project", project: w.project, runs: [a.run.id] });
  assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
  const all = w.runs
    .list(w.project)
    .filter((r) => r.state !== "ended")
    .map((r) => r.id);
  assert.equal((await act({ action: "pause-project", project: w.project, runs: all })).status, 200);
  assert.ok(all.every((id) => w.runs.run(id)!.state === "paused"));
  assert.equal((await act({ action: "resume-project", project: w.project, runs: all })).status, 200);
  const withdrawn = await send(route, { action: "withdraw", project: w.project, expected: 3 }, browser);
  assert.deepEqual([withdrawn.status, w.coordination.view(w.project).why], [200, "withdrawn"], JSON.stringify(withdrawn.body));
  // Each is told whether it could write one. Appointing with an authority is writing one: the desktop app's alone.
  assert.deepEqual([read.body.canGrant, seenInBrowser.body.canGrant], [true, false]);
  w.claims.removeDesignation(read.body.coordinator.designation);
  const { designation: _ended, ...terms } = { ...authority, expected: w.coordination.view(w.project).version };
  const both = { action: "appoint", project: w.project, session: "beta:spare", role: ROLE.directs, authority: terms };
  assert.equal((await send(route, both, browser)).status, 403);
  assert.equal(w.coordination.view(w.project).coordinator, null);
  const late = await send(route, { ...both, authority: { ...terms, expected: terms.expected - 1 } });
  assert.deepEqual([late.status, late.body.code, w.coordination.view(w.project).coordinator], [409, "stale", null]);
  const appointed = await send(route, both);
  assert.deepEqual([appointed.status, appointed.body.result.coordinator?.session, appointed.body.result.stands], [200, "beta:spare", true]);
  // Without an authority it is the role alone, from a browser page too. Its window showed that nobody coordinates: sent
  // once somebody does, it replaces nobody, and the authority that stands goes on.
  const roles = "/api/v1/working-state/designations";
  const reads = { action: "designate", project: w.project, session: "alpha:coord", role: ROLE.directs, vacant: true };
  const standing = () => {
    const { coordinator, stands, why, authority: held, version } = w.coordination.view(w.project);
    return { coordinator, stands, why, held, version, events: w.count("SELECT count(*) AS n FROM work_events WHERE action = 'designate'") };
  };
  const stood = standing();
  for (const as of [browser, undefined]) {
    const afterwards = await send(roles, reads, as);
    assert.deepEqual([afterwards.status, standing()], [409, stood], JSON.stringify(afterwards.body));
    assert.match(afterwards.body.error, /^Another session got this role after you opened this\. Nothing changed\./);
  }
  // Giving the role where somebody is known to hold it goes on replacing who does.
  const { vacant: _vacant, ...replacing } = reads;
  const replaced = await send(roles, replacing);
  assert.deepEqual([replaced.status, replaced.body.result.replaced], [200, [stood.coordinator!.designation]], JSON.stringify(replaced.body));
  assert.deepEqual([w.coordination.view(w.project).coordinator?.session, w.coordination.view(w.project).stands], ["alpha:coord", false]);
  // Two windows at once, while nobody coordinates: one is appointed, and the other is told. Neither ends the other.
  w.claims.removeDesignation(replaced.body.result.designation);
  const now = { ...both, authority: { ...terms, expected: w.coordination.view(w.project).version } };
  const two = await Promise.all([send(roles, reads, browser), send(route, now)]);
  assert.deepEqual(two.map((r) => r.status).sort(), [200, 409], JSON.stringify(two.map((r) => r.body)));
  const won = two[0].status === 200 ? ["alpha:coord", false] : ["beta:spare", true];
  assert.deepEqual([w.coordination.view(w.project).coordinator?.session, w.coordination.view(w.project).stands], won);
  w.claims.removeDesignation(w.coordination.view(w.project).coordinator!.designation);
  assert.equal((await send(roles, reads, browser)).status, 200, "a browser page appoints one that reads while nobody coordinates");
});
