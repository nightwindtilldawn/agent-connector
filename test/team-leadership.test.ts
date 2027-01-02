// Who can lead a run (src/team-leadership.ts; docs/team-autonomy.md, "Who can lead"). These tests hold that one list
// of requirements is asked of every session whichever agent it is of, that each one says what is missing or what
// can't be told, that a record of an agent's clients makes nobody eligible, that the sessions that know a run's work
// are found from the run's own records in a stated order, that a workstream's run is handed on inside its workstream,
// and that the coordinator's reading of it changes nothing of what naming a leader refuses.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { LEADERSHIP_REQUIREMENTS, type RecordedToolStartup, type SessionReadiness } from "../src/api-types.ts";
import { bars, type LeadTarget, type Presence, TeamLeadership } from "../src/team-leadership.ts";
import { codeOf, coordinationWorld, planTask, ROLE } from "./team-coordination-world.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-leadership-"));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const SESSIONS = ["alpha:coord", "alpha:l1", "alpha:l2", "beta:l3", "beta:l4", "alpha:w1", "beta:w2", "beta:spare"];
/** A tool list a client reported that is the engine's list as it stands, with everything leading takes. */
const LISTED: SessionReadiness["advertised"] = { state: true, tools: ["list_tasks", "propose_plan", "assign_task"] };

/** The coordination world with the reading of who could lead over it, and what a test changes of what that reads. */
function world() {
  const w = coordinationWorld(join(root, `w${++made}`));
  const is = {
    revoked: new Set<string>(),
    presence: new Map<string, Presence>(),
    /** Tools an agent's client isn't given now, by agent: as when an update takes one away. */
    lacks: new Map<string, string[]>(),
    /** What a session's own client reported of its tools, where it isn't the engine's current list with all of them. */
    readiness: new Map<string, Partial<SessionReadiness>>(),
    /** Sessions no relay has reported for: closed clients, or ones that never connected. */
    silent: new Set<string>(),
    recorded: new Map<string, RecordedToolStartup>(),
    /** The stand-in for decision 4's record of who arbitrates a run's work: "<run> <session>". */
    arbitrates: new Set<string>(),
  };
  // The sessions each agent lists as open, with the folder each is in.
  const deps = (w.claims as unknown as { deps: { sessionsListed?: () => Promise<unknown[]> } }).deps;
  deps.sessionsListed = async () =>
    SESSIONS.filter((key) => !w.world.closed.has(key)).map((key) => {
      const [agent, sessionId] = key.split(":");
      return { agent, sessionId, workspace: w.world.elsewhere.has(key) ? dirname(w.folder) : w.folder, title: key };
    });
  const leadership = new TeamLeadership(w.db, {
    claims: w.claims,
    access: (session) => !is.revoked.has(session),
    presence: async (session) => is.presence.get(session) ?? (w.world.closed.has(session) ? "gone" : "here"),
    offered: (agent, tool) => !is.lacks.get(agent)?.includes(tool),
    // A connected client reports the list it holds by itself: here every session's has, unless a test says otherwise.
    readiness: async (sessions) =>
      new Map(
        sessions.flatMap((s) => {
          const key = `${s.agent}:${s.sessionId}`;
          return is.silent.has(key) ? [] : [[key, { advertised: LISTED, ...is.readiness.get(key) } as SessionReadiness]];
        }),
      ),
    // The same list, as it stands at the moment of the write that hands a run on.
    advertised: (key) => (is.silent.has(key) ? undefined : (is.readiness.get(key)?.advertised ?? LISTED)),
    recorded: (agent) => is.recorded.get(agent) ?? { status: "unknown" },
    arbitrates: (run, session) => is.arbitrates.has(`${run} ${session}`),
  });
  /** A session calls once, so the engine has seen how well its calls are identified. */
  const calls = async (...sessions: string[]) => {
    for (const s of sessions) await w.call(s, "list_tasks");
  };
  const states = async (target: LeadTarget, session: string) =>
    Object.fromEntries((await leadership.eligibility(target, session)).requirements.map((r) => [r.id, r.state]));
  const lacks = async (target: LeadTarget, session: string) =>
    (await leadership.eligibility(target, session)).requirements.filter((r) => r.state !== "met").map((r) => `${r.id}:${r.state}`);
  return { w, is, leadership, calls, states, lacks };
}

/** A workstream with its leader and run, and the target that leading it is. */
async function led(name = "Auth", leader = "alpha:l1") {
  const all = world();
  const a = await all.w.workstream(name, leader, 10);
  return { ...all, a, target: { project: all.w.project, scope: a.scope, run: a.run.id } satisfies LeadTarget };
}

test("leading asks one list of requirements of every session, and a session of either agent is answered the same way", async () => {
  const { leadership, calls, target } = await led();
  await calls("alpha:w1", "beta:w2");
  const [one, two] = [await leadership.eligibility(target, "alpha:w1"), await leadership.eligibility(target, "beta:w2")];
  for (const reading of [one, two]) {
    assert.deepEqual(
      reading.requirements.map((r) => r.id),
      [...LEADERSHIP_REQUIREMENTS],
    );
    assert.deepEqual([reading.eligible, reading.requirements.filter((r) => r.state !== "met")], [true, []]);
  }
  // Nothing in the module knows an agent by name: what differs between two sessions is what the engine knows of each.
  const source = readFileSync(new URL("../src/team-leadership.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /claude|codex|grok|antigravity|gemini|muse|openai|anthropic/i);
  assert.doesNotMatch(source, /["'`]leader-2["'`]|["'`]reviewer["'`]|["'`]coordinator/);
});

test("each requirement says what is missing, or that it can't be told, and neither is taken for met", async () => {
  const { w, is, leadership, calls, states, lacks, a, target } = await led();
  await calls("alpha:w1", "beta:w2", "beta:spare");
  assert.deepEqual(await lacks(target, "beta:spare"), []);

  // Open: its agent doesn't list it, or can't say.
  w.world.closed.add("beta:spare");
  assert.deepEqual(await lacks(target, "beta:spare"), ["open:missing", "scope:unknown"]);
  w.world.closed.delete("beta:spare");
  is.presence.set("beta:spare", "unknown");
  assert.equal((await leadership.eligibility(target, "beta:spare", { presence: "unknown" })).requirements[0].state, "unknown");
  is.presence.clear();

  // Access: the owner revoked it.
  is.revoked.add("beta:spare");
  assert.deepEqual(await lacks(target, "beta:spare"), ["access:missing"]);
  is.revoked.clear();

  // Scope: its folder is in another project, the workstream isn't active or is hidden, or the folder can't be verified.
  w.world.elsewhere.add("beta:spare");
  assert.deepEqual(await lacks(target, "beta:spare"), ["scope:missing"]);
  w.world.elsewhere.clear();
  w.world.identity = null;
  assert.deepEqual(await lacks(target, "beta:spare"), ["scope:unknown"]);
  w.world.identity = "root-identity";
  assert.deepEqual(await lacks({ ...target, scope: "no-such-workstream", run: null }, "beta:spare"), ["scope:missing"]);

  // Tools: what its client is given, for every session of that agent alike, and only what leading this run takes.
  is.lacks.set("beta", ["propose_plan"]);
  assert.deepEqual(
    [await lacks(target, "beta:spare"), await lacks(target, "beta:w2"), await lacks(target, "alpha:w1")],
    [["tools:missing"], ["tools:missing"], []],
  );
  assert.match((await leadership.eligibility(target, "beta:spare")).requirements.find((r) => r.id === "tools")?.says ?? "", /isn't given propose_plan/);
  is.lacks.set("beta", ["team_overview"]);
  assert.deepEqual(await lacks(target, "beta:spare"), [], "a tool this run doesn't take isn't asked for");
  is.lacks.clear();
  // What its own client reported. Only the engine's list as it stands now, with every tool the run takes, is met.
  const reported = (advertised: SessionReadiness["advertised"]) => is.readiness.set("beta:spare", { advertised });
  const tools = async () => (await leadership.eligibility(target, "beta:spare")).requirements.find((r) => r.id === "tools");
  reported({ state: false, reason: "The client has not listed the tools yet." });
  assert.deepEqual(await lacks(target, "beta:spare"), ["tools:missing"]);
  reported({ state: true, tools: ["list_tasks"] });
  assert.deepEqual(await lacks(target, "beta:spare"), ["tools:missing"]);
  assert.match((await tools())?.says ?? "", /reported has no propose_plan/);
  reported({ state: true, tools: ["list_tasks", "propose_plan", "assign_task"] });
  assert.deepEqual(await lacks(target, "beta:spare"), []);
  // A list from before the tools changed is no evidence of the one the client holds now: it can't be told.
  reported({ state: "unknown", reason: "The tool list changed after it was advertised." });
  assert.deepEqual(await lacks(target, "beta:spare"), ["tools:unknown"]);
  is.readiness.clear();
  // No report tied to the session at all: it can't be told either, whatever its agent's other clients did. A record
  // that some client of its agent listed the tools makes nobody eligible, and one that none did only words the answer.
  is.silent.add("beta:spare");
  assert.deepEqual([await lacks(target, "beta:spare"), await lacks(target, "alpha:w1")], [["tools:unknown"], []]);
  assert.match((await tools())?.says ?? "", /hasn't reported the tool list as it is now/);
  is.recorded.set("beta", { status: "resolved", phase: "listed" });
  assert.deepEqual(await lacks(target, "beta:spare"), ["tools:unknown"]);
  is.recorded.set("beta", { status: "resolved", phase: "initialized" });
  assert.deepEqual([await lacks(target, "beta:spare"), await lacks(target, "beta:w2")], [["tools:unknown"], []]);
  assert.match((await tools())?.says ?? "", /No client of its agent has listed/);
  is.recorded.clear();
  // The same without any reading of what clients report: nobody's tools are known, so nobody's are met.
  const blind = new TeamLeadership(w.db, { claims: w.claims, access: () => true, presence: async () => "here", offered: () => true });
  assert.deepEqual((await blind.equipped(target, "alpha:w1")).state, "unknown");
  is.silent.clear();

  // Identity: never seen, seen with a name its call gave only, and seen again with one the engine derived.
  assert.deepEqual(await lacks(target, "beta:l4"), ["identity:unknown"]);
  w.world.trust.set("beta:l4", "routing");
  await calls("beta:l4");
  assert.deepEqual(await lacks(target, "beta:l4"), ["identity:missing"]);
  // A record that its agent's clients list tools makes nobody eligible: it never stands in for anything else.
  is.recorded.set("beta", { status: "resolved", phase: "listed" });
  assert.equal((await leadership.eligibility(target, "beta:l4")).eligible, false);
  is.recorded.clear();
  w.world.trust.delete("beta:l4");
  await calls("beta:l4");
  assert.deepEqual(await lacks(target, "beta:l4"), []);

  // Free: it has a part in another run.
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  await calls("alpha:l2");
  assert.deepEqual(await lacks(target, "alpha:l2"), ["free:missing"]);
  assert.deepEqual(await lacks({ ...target, scope: b.scope, run: b.run.id }, "alpha:l2"), [], "its own run isn't another run");

  // Apart: it reviews in this part of the project, or coordinates the project. One that reviews elsewhere may lead here.
  await w.claims.applyScope(w.claims.previewScope({ kind: "grant", project: w.project, scope: a.scope, role: ROLE.review, session: "beta:w2" }).token);
  assert.deepEqual(await lacks(target, "beta:w2"), ["apart:missing"]);
  assert.deepEqual((await states({ ...target, scope: b.scope, run: b.run.id }, "beta:w2")).apart, "met");
  await w.appoint();
  await calls("alpha:coord");
  assert.deepEqual(await lacks(target, "alpha:coord"), ["apart:missing"]);

  // What the engine asks before it names anybody by itself: what is missing bars anybody, and what can't be told bars
  // a session the owner didn't list. Of the tools it bars a listed one too: no run goes to a client on a guess.
  const [gone, untold, toolless] = [
    { id: "access", state: "missing", says: "" },
    { id: "identity", state: "unknown", says: "" },
    { id: "tools", state: "unknown", says: "" },
  ] as const;
  assert.deepEqual([bars(gone, true), bars(gone, false), bars(untold, true), bars(untold, false)], [true, true, false, true]);
  assert.deepEqual([bars(toolless, true), bars(toolless, false)], [true, true]);
});

test("a session named to review a run's task, or one that approved its workstream's plan, is kept apart from leading it", async () => {
  const { w, is, leadership, calls, lacks, a, target } = await led();
  await w.appoint();
  w.grant([a.scope], { plans: { claimsWithoutAsking: true } });
  await calls("alpha:w1", "beta:w2", "beta:spare", "alpha:coord");
  const proposed = await w.propose("alpha:l1", w.runs.run(a.run.id)!, a.scope, [planTask("parse", { agent: "alpha:w1", reviewer: "beta:w2" })]);
  assert.equal(proposed.ok, true, JSON.stringify(proposed));
  const plan = w.waiting(a.run.id);
  const approved = await w.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.deepEqual(await lacks(target, "beta:w2"), ["apart:missing"], "the task's reviewer");
  assert.deepEqual(await lacks(target, "alpha:coord"), ["apart:missing"], "who approved the plan");
  // The worker of the run's task may lead it: it judges nobody's work.
  assert.deepEqual(await lacks(target, "alpha:w1"), []);
  // With its plan approved the run takes no proposal from whoever leads next, so that tool isn't asked for.
  assert.deepEqual(await lacks(target, "beta:spare"), []);
  // Who arbitrates a dispute over the run's work is kept apart too. That record is another decision's, read through
  // one seam: here a stand-in says so of one session, for this run and no other.
  is.arbitrates.add(`${a.run.id} beta:spare`);
  assert.deepEqual(await lacks(target, "beta:spare"), ["apart:missing"]);
  assert.match(leadership.judges(target, "beta:spare") ?? "", /arbitrates a dispute over this run's work/);
  assert.equal(leadership.recheck(target, "beta:spare", true)?.id, "apart", "read again inside the write, of a session the owner listed too");
  assert.equal(leadership.judges({ ...target, run: null }, "beta:spare"), null);
  assert.deepEqual(await lacks(target, "alpha:w1"), [], "and nobody else is");
});

test("the sessions that know a run's work come from its own records, in a stated order that names no agent", async () => {
  const { w, leadership, a } = await led();
  // Before the run: another session led this workstream, and the owner named the one that leads now. A reviewer has a
  // role for it too. Both have had a part in the workstream, which is the last place in the order.
  const run = a.run.id;
  assert.deepEqual(leadership.familiar(run), []);
  await w.claims.applyScope(w.claims.previewScope({ kind: "grant", project: w.project, scope: a.scope, role: ROLE.review, session: "beta:l4" }).token);
  assert.deepEqual(leadership.familiar(run), ["beta:l4"]);
  // The plan names a worker for each task.
  const tasks = [planTask("parse", { agent: "beta:w2" }), planTask("render", { agent: "alpha:w1" })];
  assert.equal((await w.propose("alpha:l1", w.runs.run(run)!, a.scope, tasks)).ok, true);
  w.plans.approve(w.waiting(run).id, 1);
  assert.deepEqual(leadership.familiar(run), ["beta:w2", "alpha:w1", "beta:l4"], "named workers in the plan's order, then who had a role");
  // The engine hands the run on: the leader it had is the first that knows it, and the one that leads now isn't listed.
  const hand = (session: string) =>
    w.claims.succeed(
      { project: w.project, scope: a.scope, session, role: ROLE.lead },
      { replaces: w.runs.run(run)!.leader!, endOpen: true },
      { id: run },
      { policy: 1, reason: "failover", still: () => {}, made: () => {} },
    );
  assert.equal((await hand("beta:spare")).state, "live");
  assert.deepEqual(leadership.familiar(run), ["alpha:l1", "beta:w2", "alpha:w1", "beta:l4"]);
  // The owner takes the run from that one and gives it to another: the engine doesn't put back what the owner changed.
  // It had a role for the workstream, which the last place of the order would read: the bar is on every place.
  await w.lead(a.scope, "beta:l3");
  assert.equal(w.runs.run(run)!.leaderSession, "beta:l3");
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_parts WHERE workstream = ? AND session = 'beta:spare'", a.scope), 1);
  assert.deepEqual(leadership.familiar(run), ["alpha:l1", "beta:w2", "alpha:w1", "beta:l4"], "beta:spare, which the owner replaced, is in no place");
  // The same of a leader that is also a named worker and whose role the owner removed, with no leader named in its
  // place at that moment: the run was left without one, and whoever the owner names next, that session stays out.
  assert.equal((await hand("beta:w2")).state, "live");
  assert.equal(w.runs.run(run)!.leaderSession, "beta:w2");
  await w.claims.applyScope(w.claims.previewScope({ kind: "remove", project: w.project, scope: a.scope, designation: w.runs.run(run)!.leader! }).token);
  assert.equal(w.runs.run(run)!.leader, null);
  assert.deepEqual(
    leadership.familiar(run),
    ["beta:l3", "alpha:l1", "alpha:w1", "beta:l4"],
    "the engine handed the run on from beta:l3, and the owner took it from beta:w2",
  );
  await w.lead(a.scope, "beta:l3");
  assert.deepEqual(leadership.familiar(run), ["alpha:l1", "alpha:w1", "beta:l4"], "named worker and former leader beta:w2 is in no place");
  // The owner's reading lists who could lead now, those that know the work first and marked.
  for (const s of ["beta:w2", "alpha:w1", "alpha:l1", "alpha:l2"]) await w.call(s, "list_tasks");
  const view = await leadership.view({ project: w.project, scope: a.scope, run }, "beta:l4");
  assert.deepEqual([view.asked?.eligible, view.asked?.requirements.filter((r) => r.state !== "met").map((r) => r.id)], [false, ["identity", "apart"]]);
  assert.deepEqual(
    view.alternatives.map((x) => `${x.session}${x.familiar ? " knows" : ""}`),
    ["alpha:l1 knows", "alpha:w1 knows", "alpha:l2", "beta:w2"],
    "the owner may still name the one they removed: it is listed as any session is, and not as one the engine would choose",
  );
  assert.equal(
    await codeOf(() => leadership.view({ project: w.project, scope: "", run }, null)),
    "unknown",
    "a run asked about in another part of the project",
  );
});

test("a workstream's run is handed on inside its workstream, to replace exactly the leader that was read", async () => {
  const { w, a } = await led();
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  const before = w.runs.run(a.run.id)!;
  const allowed = { policy: 1, reason: "failover", still: () => {}, made: () => {} };
  const hand = (replaces: string, session = "beta:spare", endOpen = false) =>
    w.claims.succeed({ project: w.project, scope: a.scope, session, role: ROLE.lead }, { replaces, endOpen }, { id: a.run.id }, allowed);
  // What the policy that may hand the run on reads of its leader: the role, its actions, and nothing open under it.
  const lead = w.claims.scopedLead(before.leader!);
  assert.deepEqual([lead?.scope, lead?.role, lead?.open], [a.scope, ROLE.lead, false]);
  assert.equal(w.claims.scopedLead("no-such-designation"), null);
  // Another designation than the one that leads there now: the other workstream's leader, or one that ended.
  assert.equal(await codeOf(() => hand(w.runs.run(b.run.id)!.leader!)), "stale");
  // The project's folder can't be verified now.
  w.world.identity = null;
  assert.equal(await codeOf(() => hand(before.leader!)), "scope-unavailable");
  w.world.identity = "root-identity";
  // A session that isn't open now is refused by the grant's own check.
  w.world.closed.add("beta:spare");
  assert.notEqual(await codeOf(() => hand(before.leader!)), null);
  w.world.closed.delete("beta:spare");
  assert.deepEqual([w.runs.run(a.run.id)!.leader, w.runs.run(b.run.id)!.leaderSession], [before.leader, "alpha:l2"], "nothing changed");

  // An offer is open under the leader. Its designation's end would end the offer, so the handoff is refused unless
  // the owner's policy said a handoff may end what is open, and nothing of the offer changes by the refusal.
  await w.call("alpha:w1", "list_tasks");
  w.claims.setSettings(w.project, { mode: "ask", team: "ask", offers: "designated" });
  assert.equal((await w.propose("alpha:l1", before, a.scope, [planTask("parse")])).ok, true);
  w.plans.approve(w.waiting(a.run.id).id, 1);
  const parse = w.db.prepare("SELECT task FROM team_run_tasks WHERE run = ? AND key = 'parse'").get(a.run.id) as { task: string };
  const offered = await w.call("alpha:l1", "assign_task", {
    designation: before.leader,
    task: parse.task,
    revision: w.state.task(parse.task)!.revision,
    to: "alpha:w1",
  });
  assert.equal(offered.ok, true, JSON.stringify(offered));
  const offers = () => w.count("SELECT count(*) AS n FROM work_offers WHERE designation = ? AND state IN ('held', 'pending')", before.leader!);
  assert.deepEqual([offers() > 0, w.claims.scopedLead(before.leader!)?.open], [true, true]);
  const open = offers();
  assert.equal(await codeOf(() => hand(before.leader!)), "open-work");
  assert.deepEqual([offers(), w.runs.run(a.run.id)!.leader], [open, before.leader]);

  const made = await hand(before.leader!, "beta:spare", true);
  assert.equal(offers(), 0, "ended with the designation, as the owner's policy allowed");
  assert.deepEqual([made.state, made.replaced], ["live", [before.leader]]);
  const now = w.db.prepare("SELECT session, scope, state FROM work_designations WHERE id = ?").get(made.designation) as Record<string, unknown>;
  assert.deepEqual({ ...now }, { session: "beta:spare", scope: a.scope, state: "live" });
  assert.deepEqual([w.runs.run(a.run.id)!.leaderSession, w.runs.run(b.run.id)!.leaderSession], ["beta:spare", "alpha:l2"]);
  // One leader for the workstream, and the earlier one's designation ended: a second hand-over for the same reading is stale.
  assert.equal(w.count("SELECT count(*) AS n FROM work_designations WHERE scope = ? AND state = 'live' AND role = ?", a.scope, ROLE.lead), 1);
  assert.equal(await codeOf(() => hand(before.leader!, "beta:l4")), "stale");
  // It took part in the workstream, where every bar on such a part reads it (the coordinator's plan approval among them).
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_parts WHERE workstream = ? AND session = 'beta:spare'", a.scope), 1);
});

test("the coordinator reads which of the sessions it may name could lead a workstream, and naming one refuses what it refused before", async () => {
  const { w, leadership, calls } = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  await w.workstream("Mobile", "alpha:l2", 10);
  await w.appoint();
  const listed = ["alpha:l2", "beta:l4", "beta:spare"];
  w.grant([a.scope], { leaders: { role: ROLE.lead, sessions: listed, endOpen: false } });
  await calls("alpha:l2", "beta:spare");
  const ask = (args: Record<string, unknown> = {}, session = "alpha:coord") => w.call(session, "team_coordinate", args);
  // Without the reading wired in, and without asking, the coordinator's reading is what it was.
  const plain = await ask();
  assert.equal("eligibility" in plain, false);
  assert.deepEqual(await ask({ eligibility: a.scope }), plain);
  (w.coordination as unknown as { deps: { leadership: unknown } }).deps.leadership = (target: LeadTarget, session: string) =>
    leadership.eligibility(target, session);
  assert.deepEqual(await ask(), plain);

  const read = (await ask({ eligibility: a.scope })) as Record<string, any>;
  assert.equal(read.ok, true, JSON.stringify(read).slice(0, 300));
  const { eligibility, ...rest } = read;
  assert.deepEqual(rest, plain, "everything else of the reading is as it was");
  assert.equal(eligibility.workstream, a.scope);
  assert.deepEqual(
    eligibility.leaders.map((l: any) => [l.session, l.couldLead, l.lacks.map((r: any) => `${r.id}:${r.state}`)]),
    [
      ["alpha:l2", false, ["free:missing"]],
      ["beta:l4", false, ["identity:unknown"]],
      ["beta:spare", true, []],
    ],
    "only the sessions the owner listed for it, each with what it lacks",
  );
  // It is a reading for the coordinator alone, of a workstream in its scope.
  assert.equal((await ask({ eligibility: a.scope }, "alpha:l1")).code, "not-coordinating");
  assert.equal((await ask({ eligibility: w.stream("Billing") })).code, "outside-authority");
  // Naming is decided by its own act, as before: a session with a part in another run is refused in the same words,
  // and one of which something can't be told is named, since the reading refuses nothing.
  const target = () => w.target(a.scope);
  const name = (session: string) => w.act("name-leader", { workstream: a.scope, session, seen: { epoch: target().epoch, ends: [target().designation] } });
  assert.equal((await name("alpha:l2")).code, "participant-unavailable");
  assert.equal((await name("alpha:w1")).code, "outside-authority");
  assert.equal((await name("beta:l4")).ok, true);
  assert.equal(target().session, "beta:l4");
});
