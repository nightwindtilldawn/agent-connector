// How a team run stands (web/src/team-standing.ts): whether somebody works on it, and where nobody does, what it waits
// for. "Running" said all of this before, so a run that waited for its owner or for a CI check read like one at work.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { TeamTaskView } from "../src/api-types.ts";
import { assignments } from "../web/src/team-activity.ts";
import type { TeamPageData, TeamTask } from "../web/src/team-contract.ts";
import { type SampleState, teamSample } from "../web/src/team-sample.ts";
import { standing, streamStanding } from "../web/src/team-standing.ts";
import { needs, notices, pageState, taskState } from "../web/src/team-view.ts";

const AUTH = "codex:sample-auth";
const DOCS = "claude:sample-docs";
const stands = (data: TeamPageData) => {
  const { state, label, tone } = standing(data);
  return [state, label, tone];
};
const sample = (state: SampleState, more: Partial<TeamPageData> = {}) => ({ ...teamSample(state), ...more });
/** The run with one task left, held by a session that isn't in a turn. */
const between = (more: Partial<TeamPageData> = {}, task: Partial<TeamTask> = {}, work: Partial<TeamTaskView> = {}) => {
  const data = sample("waits-agent", more);
  return {
    ...data,
    tasks: data.tasks.map((t) => (t.id === "t-reset" ? { ...t, ...task } : t)),
    taskStates: { ...data.taskStates, "t-reset": { ...data.taskStates!["t-reset"]!, ...work } },
  };
};
const inTurn = (data: TeamPageData, session: string, working = true) => ({
  ...data,
  sessions: data.sessions.map((s) => (s.session === session ? { ...s, working } : s)),
});

test("at work, waiting for an agent, for CI, for memory, for the owner, recovering, paused, completed and stopped are each told apart", () => {
  assert.deepEqual(
    (["run", "waits-agent", "waits-ci", "waits-memory", "recovering", "subscription-only", "paused", "paused-all", "limit", "nothing"] as const).map((s) => [
      s,
      ...stands(teamSample(s)),
    ]),
    [
      ["run", "working", "Working", "success"],
      ["waits-agent", "agents", "Waits for an agent", "info"],
      ["waits-ci", "background", "Waits for CI", "info"],
      ["waits-memory", "resources", "Low on memory", "warning"],
      ["recovering", "recovering", "Recovering", "info"],
      ["subscription-only", "owner", "Waits for you", "warning"],
      ["paused", "paused", "Run paused", "neutral"],
      ["paused-all", "paused-all", "Everything paused", "neutral"],
      ["limit", "limit", "Turn limit reached", "warning"],
      ["nothing", "nothing", "Nothing to do", "neutral"],
    ],
  );
  assert.deepEqual(
    (["ended", "stopped", "no-run"] as const).map((s) => stands(teamSample(s)).slice(0, 2)),
    [
      ["completed", "Run completed"],
      ["stopped", "Run stopped"],
      ["no-run", "No Team run"],
    ],
  );
});

test("each of them says what is going on or waited for", () => {
  const why = (data: TeamPageData) => standing(data).why ?? "";
  assert.equal(why(teamSample("run")), "Codex · Auth is in a turn.");
  assert.equal(why(teamSample("waits-agent")), "Codex · Auth has “Fix the reset email bug”, and is between turns.");
  assert.match(why(teamSample("waits-ci")), /^“Fix the reset email bug” waits for a CI check, until about \d/);
  assert.equal(why(teamSample("waits-memory")), "Free memory is low. A wake-up to Codex · Auth waits for that.");
  assert.match(why(teamSample("recovering")), /^Claude Code · Lead the login work leads it and is gone\. Another session takes its place/);
  assert.equal(why(teamSample("subscription-only")), "A plan waits for your approval. 6 more under Needs you.");
  // An ended run says how much it left.
  assert.equal(why(teamSample("ended")), "Every task of the plan is done.");
  assert.equal(why(teamSample("stopped")), "You stopped it. 1 of its 4 tasks isn't done.");
  assert.equal(notices(teamSample("stopped"))[0]?.text, "You stopped it. 1 of its 4 tasks isn't done.");
  const off = teamSample("stopped");
  assert.equal(why({ ...off, run: { ...off.run!, reason: "team-off" } }), "Team was turned off for this project. 1 of its 4 tasks isn't done.");
});

test("a run is at work only while a session whose move it is has a turn: another's turn says nothing of it", () => {
  const data = between();
  assert.equal(standing(inTurn(data, AUTH)).state, "working");
  assert.equal(standing(inTurn(data, data.leader!.session)).state, "working", "its leader's turn is the run's");
  assert.equal(standing(inTurn(data, DOCS)).state, "agents", "a session with no move in the run");
  // Its review is another session's move, and the worker's own turn is over.
  const review = between({}, { proposal: { id: "p", verdict: null, confirmable: false }, reviewer: DOCS });
  assert.equal(standing(review).why, "Claude Code · Docs and reviews has “Fix the reset email bug” to review.");
  assert.equal(standing(inTurn(review, DOCS)).state, "working");
  // Its agent says that it works, and nothing was heard of that for a while: neither "Working" nor an end is claimed.
  const quiet = { ...data, sessions: data.sessions.map((s) => (s.session === AUTH ? { ...s, state: "running" as const } : s)) };
  assert.deepEqual(stands(quiet), ["working", "May be working", "info"]);
  // A session that nothing lists is known by the engine's own record of its turns.
  const open = { id: 1, session: AUTH, startedAt: 1, endedAt: null, ended: null, claims: [], branch: null, commit: null };
  const unlisted = (turns: TeamPageData["turns"]) => standing({ ...data, turns, sessions: data.sessions.filter((s) => s.session !== AUTH) }).state;
  assert.deepEqual([unlisted([open]), unlisted([{ ...open, endedAt: 2, ended: "finished" }])], ["working", "agents"]);
});

test("what is short is named: billing, a usage limit, a free place. Billing isn't an agent's turn", () => {
  const held = (hold: "billing" | "sessions-working" | "busy" | "low-disk" | "usage-limit" | "provider-error") => {
    const data = teamSample("waits-memory");
    return standing({ ...data, wakes: data.wakes!.map((w) => ({ ...w, hold })) });
  };
  assert.deepEqual([held("billing").state, held("billing").label], ["resources", "Held by billing"]);
  assert.deepEqual([held("sessions-working").state, held("sessions-working").label], ["resources", "Waits for a free place"]);
  assert.deepEqual([held("low-disk").state, held("low-disk").label], ["resources", "Low on disk space"]);
  assert.deepEqual([held("usage-limit").state, held("usage-limit").label], ["resources", "At a usage limit"]);
  assert.deepEqual([held("provider-error").state, held("provider-error").label], ["resources", "Waits for a provider"]);
  assert.equal(held("busy").state, "agents");
  const spent = { id: 1, session: AUTH, startedAt: 1, endedAt: 2, ended: "usage-limit" as const, claims: [], branch: null, commit: null };
  assert.deepEqual([standing(between({ turns: [spent] })).state, standing(between({ turns: [spent] })).label], ["resources", "At a usage limit"]);
  assert.equal(standing(between({ turns: [{ ...spent, ended: "finished" }] })).state, "agents");
});

test("a worker's place that passes to another session is recovery, and a leader nobody can follow is the owner's", () => {
  const claim = { id: "c", session: AUTH, state: "lapsed", progress: "in_progress", basis: "plan-offer" };
  const offer = { id: "o", to: DOCS, state: "pending" as const, reason: null, expiresAt: null };
  const passes = between({}, { column: "ready", holder: null }, { claim, offer, phase: "offered" });
  assert.deepEqual(stands(passes), ["recovering", "Recovering", "info"]);
  assert.match(standing(passes).why ?? "", /^“Fix the reset email bug” passes from Codex · Auth to Claude Code · Docs and reviews/);
  assert.equal(standing(between({}, { column: "ready", holder: null }, { claim: null, offer })).state, "agents", "a first offer replaces nobody");
  const data = teamSample("recovering");
  // The wake-up that waits for the gone leader asks the owner to open its session. While another takes over, they needn't.
  const [held] = teamSample("leader-closed").wakes!;
  assert.equal(standing({ ...data, wakes: [held!] }).state, "recovering");
  assert.equal(standing({ ...data, wakes: [held!], run: { ...data.run!, handoff: undefined } }).state, "owner");
  const nobody = { ...data, run: { ...data.run!, handoff: "no-successor" as const } };
  assert.deepEqual(stands(nobody), ["owner", "Waits for you", "warning"]);
  // The engine looks once a pass: one that is open again isn't called gone.
  const back = { ...data, sessions: data.sessions.map((s) => ({ ...s, open: true })) };
  assert.equal(standing(back).state, "agents");
});

test("a blocked task waits for its leader while the leader is asked first, and for the owner once nobody else will act", () => {
  const data = teamSample("circle");
  assert.deepEqual(stands(data), ["agents", "Waits for an agent", "info"]);
  assert.equal(standing(data).why, "“Fix the reset email bug” is blocked, and Claude Code · Lead the login work is asked first.");
  // The owner may answer it all the same, so it stays where that is done.
  assert.deepEqual(
    needs(data, null).map((n) => n.kind),
    ["blocker"],
  );
  const listed = (reason: string, last: string | null) => ({
    ...data,
    taskStates: { ...data.taskStates, "t-reset": { ...data.taskStates!["t-reset"]!, listed: { id: null, reason, at: 1, last } } },
  });
  assert.deepEqual(stands(listed("worker-blocked", "circular")), ["owner", "Waits for you", "warning"]);
  assert.equal(standing({ ...data, leader: null }).state, "owner");
  // Something else of the run that is the owner's comes first.
  const two = teamSample("run").permissions;
  assert.equal(standing({ ...data, permissions: two }).state, "owner");
});

test("a turn that may be stuck is never called working", () => {
  const data = teamSample("turn-stuck");
  assert.deepEqual(stands(data), ["working", "May be working", "info"]);
  assert.equal(taskState(data, data.tasks.find((t) => t.id === "t-reset")!).label, "Its turn may be stuck");
  assert.match(assignments(data, []).says, /^1 whose turn may be stuck, /);
});

test("a task that waits for a task outside the run isn't nothing to do", () => {
  const data = between({}, { column: "waiting", holder: null, dependencies: ["t-outside"] }, { claim: null, phase: "waiting" });
  assert.equal(pageState(data), "running");
  assert.deepEqual(
    notices(data).map((n) => n.id),
    [],
  );
  assert.deepEqual(
    [standing(data).label, standing(data).why],
    ["Waits for another task", "“Fix the reset email bug” begins once a task it comes after is done."],
  );
});

test("a task its holder isn't at isn't called working: it says what the holder waits for, or that it is between turns", () => {
  const label = (data: TeamPageData) => taskState(data, data.tasks.find((t) => t.id === "t-reset")!).label;
  assert.equal(label(between()), "Between turns");
  assert.equal(label(inTurn(between(), AUTH)), "Working");
  assert.equal(label(teamSample("waits-ci")), "Waits for CI");
  const started = (kind: string) => label(between({}, {}, { waits: "background", background: { kind, note: "", until: 1 } }));
  assert.deepEqual(["tests", "build", "other"].map(started), ["Waits for its tests", "Waits for a build", "Waits for background work"]);
  const data = between();
  assert.equal(label({ ...data, sessions: data.sessions.map((s) => ({ ...s, open: false })) }), "Its session is closed");
  const spent = { id: 1, session: AUTH, startedAt: 1, endedAt: 2, ended: "usage-limit" as const, claims: [], branch: null, commit: null };
  assert.equal(label(between({ turns: [spent] })), "At its usage limit");
  // Nothing says whether that session is there: the board's own word stands.
  assert.equal(label({ ...data, sessions: data.sessions.filter((s) => s.session !== AUTH) }), "Working");
});

test("a workstream's row says the same of its own run, by the same rule, and how an ended one ended", () => {
  const row = (state: SampleState, more: object = {}) => {
    const data = teamSample(state);
    const run = data.run && {
      ...data.run,
      tasks: [],
      leaderLacks: [],
      work: Object.values(data.taskStates ?? {}),
      turns: data.turns ?? [],
      latestPlan: { revision: 1, state: "approved" as const },
      ...more,
    };
    const execution = { mode: "workstreams", targets: [{ scope: "ws-login", session: data.leader?.session ?? null }] } as unknown as TeamPageData["execution"];
    const { label, why } = streamStanding(
      { ...data, run: null, execution, permissions: [], wakes: null },
      { scope: "ws-login", run, tasks: data.tasks, attention: [], wakes: data.wakes, permissions: [] },
    );
    return [label, why?.split(/[,.]/)[0] ?? null];
  };
  assert.deepEqual(row("waits-agent"), ["Waits for an agent", "Codex · Auth has “Fix the reset email bug”"]);
  assert.deepEqual(row("waits-ci"), ["Waits for CI", "“Fix the reset email bug” waits for a CI check"]);
  assert.deepEqual(row("waits-memory"), ["Low on memory", "Free memory is low"]);
  assert.deepEqual(row("recovering"), ["Recovering", "Claude Code · Lead the login work leads it and is gone"]);
  assert.deepEqual(row("stopped"), ["Stopped", "You stopped it"]);
  assert.deepEqual(row("ended"), ["Completed", null]);
  assert.deepEqual(row("paused"), ["Paused", null]);
  // What stops a run is the badge, and that somebody works on it all the same is said beside it.
  assert.deepEqual(row("run"), ["Blocked", "Codex · Auth is in a turn"]);
  assert.deepEqual(row("waits-agent", { latestPlan: { revision: 2, state: "proposed" } }), ["Plan waiting", null]);
  assert.deepEqual(row("no-run"), ["No run", null]);
});

test("the page's badge, its header and its rows take these words, and none has a list of its own", () => {
  const read = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  const page = read("TeamPage.tsx");
  assert.match(page, /const stands = standing\(data\);/);
  assert.match(page, /\{overview \? "Project" : stands\.label\}/);
  assert.match(page, /\{!overview && live && stands\.why && <p className="team-meta">\{stands\.why\}<\/p>\}/);
  assert.match(read("TeamStreams.tsx"), /const status = streamStanding\(data, row\);/);
  for (const file of ["TeamPage.tsx", "TeamStreams.tsx"]) assert.doesNotMatch(read(file), /"Running"|"Run ended"/, file);
});
