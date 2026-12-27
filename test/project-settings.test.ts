// What the Workbench says a change of a project's settings would do, before the owner makes it
// (web/src/project-settings.ts), and the projects it can be made for. What the engine does is tested in
// test/working-claims.test.ts and test/working-offers.test.ts; a request whose task moved is checked against it here.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Board, SessionView } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { WorkClaims } from "../src/working-claims.ts";
import { WorkingState } from "../src/working-state.ts";
import { expectedRuns, modeEffects, modePreview, offersEffect, openRunOf, teamEffects } from "../web/src/project-settings.ts";
import type { TeamRunsAnswer } from "../web/src/team-contract.ts";
import { workspace } from "../web/src/workspace.ts";

const P = "C:\\synthetic\\alpha";
const OTHER = "C:\\synthetic\\beta";
const task = (id: string, change: object = {}, project: string | null = P) => ({
  ...{ id, title: id, project, revision: 1, createdAt: 1, column: "ready", claim: null, proposal: null, requests: [], offers: [], endedOffers: [] },
  ...{ notes: [], endedClaims: [], earlierReviews: [], ...change },
});
const claim = (basis: string) => ({ id: "c-" + basis, holder: "claude:one", basis, acquiredAt: 1 });
const board = (mode: string, tasks: object[], more: object = {}) =>
  ({ tasks, projects: [{ project: P, mode, offers: "owner" }], designations: [], roles: [], ...more }) as unknown as Board;

const busy = [
  task("auto", { claim: claim("allow-corroborated"), proposal: { id: "p", confirmationNeeds: null } }),
  task("auto-2", { claim: { ...claim("allow-corroborated"), id: "c-second" } }),
  task("approved", { claim: claim("owner-approved") }),
  task("asked", { requests: [{ id: "r", revision: 1 }] }),
  task("offered", { offers: [{ id: "o", from: "owner" }] }),
  task("elsewhere", { claim: claim("allow-corroborated"), requests: [{ id: "r2", revision: 1 }], offers: [{ id: "o2", from: "owner" }] }, OTHER),
];
const role = (project: string, state: string) => ({ id: project + state, project, state, session: "claude:lead" });

test("turning agents Off names everything that ends in that project, and that roles don't come back", () => {
  const now = board("allow", busy, { designations: [role(P, "live"), role(P, "ended"), role(OTHER, "live")] });
  assert.deepEqual(modeEffects(now, P, "off"), [
    "3 live claims end.",
    "1 completion proposal on them can’t be confirmed any more.",
    "1 claim request waiting for you closes.",
    "1 open offer ends.",
    "1 role ends, with any review under way.",
    "Turning agents on again doesn’t bring roles back.",
  ]);
  assert.deepEqual(modeEffects(board("ask", [task("idle")]), P, "off"), ["No claim, request, offer or role is open here now, so nothing ends."]);
});

test("turning agents or Team off names the team run it ends, and never says that nothing ends while one is open or can't be read", () => {
  const idle = board("ask", [task("idle")]);
  const ends = "The team run “Make signing in simpler.” ends, and can't be started again. Its tasks stay as they are.";
  assert.deepEqual(modeEffects(idle, P, "off", { goal: "Make signing\n in simpler." }), [ends]);
  const unread =
    "You can turn this off once Agent Connector checks for open runs. A team run that is open here ends, and can't be started again. Its tasks stay as they are.";
  assert.deepEqual(modeEffects(idle, P, "off", "unread"), [unread]);
  assert.equal(teamEffects("off", "ask", "unread")[0], unread);
  assert.doesNotMatch([...modeEffects(idle, P, "allow", "unread"), ...teamEffects("ask", "ask", "unread")].join(" "), /checks for open runs/);
  assert.deepEqual(modeEffects(idle, P, "off", null), ["No claim, request, offer or role is open here now, so nothing ends."]);
  // Only Off ends a run.
  assert.ok(![...modeEffects(idle, P, "allow", { goal: "Any." }), ...teamEffects("ask", "ask")].some((l) => /team run “/.test(l)));
  assert.equal(teamEffects("off", "ask", { goal: "Make signing in simpler." })[0], ends);
  assert.equal(teamEffects("off", "ask", null)[0], "No team run is open here, so none ends.");
  // A goal can be long: enough of it to know the run by.
  assert.ok(modeEffects(idle, P, "off", { goal: "x".repeat(500) })[0].length < 180);
  // Which run that is comes from the engine's own answer: the one that hasn't ended.
  const run = (goal: string, state: string) => ({ goal, state }) as unknown as TeamRunsAnswer["runs"][number];
  assert.equal(openRunOf({ runs: [run("Second.", "ended"), run("First.", "ended")] }), null);
  assert.deepEqual(openRunOf({ runs: [run("Third.", "paused"), run("Second.", "ended")] }), { goal: "Third." });
});

test("a confirmation names the exact affected claims and distinguishes unread, empty and single-run previews", () => {
  const now = board("allow", busy, { projects: [{ project: P, mode: "allow", team: "ask" }] });
  assert.deepEqual(modePreview(now, P, "ask", null).expectedClaims, ["c-allow-corroborated", "c-second"]);
  const read = openRunOf({ runs: [{ id: "r1", goal: "Ship", state: "paused" } as TeamRunsAnswer["runs"][number]] });
  assert.deepEqual(modePreview(now, P, "off", read), {
    expectedMode: "allow",
    expectedTeam: "ask",
    expectedClaims: ["c-allow-corroborated", "c-second", "c-owner-approved"],
    expectedRuns: ["r1"],
  });
  assert.deepEqual(expectedRuns(null), []);
  assert.equal(expectedRuns("unread"), undefined);
});

test("the owner's settings confirmation cannot end a newer claim, even when the mode still matches", () => {
  const db = openDb(":memory:");
  try {
    const ws = new WorkingState(db);
    const claims = new WorkClaims(db, ws, {
      access: new AgentAccess(db),
      projectOf: () => P,
      sessionNow: async () => ({ workspace: P }),
      scopeIdentity: () => "synthetic",
    });
    ws.create([{ id: "first", title: "First", objective: "Do it.", acceptance: ["It works"], project: P }]);
    const principal = { kind: "agent-session" as const, agent: "claude", sessionId: "one", workspace: P, evidence: [], trust: "corroborated" as const };
    const shown = { mode: claims.settings(P).mode };
    claims.setSettings(P, { mode: "allow" });
    const read = { mode: "allow", claims: [] };
    assert.equal(claims.claim({ principal, request: "take", integration: "claude" }, "first").ok, true);
    const claim = claims.board().tasks[0].claim!;
    const decisions = () => db.prepare("SELECT count(*) AS n FROM work_policy_decisions").get();
    const before = decisions();
    for (const preview of [shown, read, { mode: "allow", claims: ["different"] }]) {
      assert.throws(() => claims.setSettings(P, { mode: "ask", shown: preview }), { code: "stale" });
      assert.equal(claims.settings(P).mode, "allow");
      assert.equal(claims.board().tasks[0].claim?.id, claim.id);
      assert.deepEqual(decisions(), before);
    }
    claims.setSettings(P, { reviewTrust: "corroborated" });
    const saved = claims.setSettings(P, { mode: "ask", shown: { mode: "allow", claims: [claim.id] } });
    assert.deepEqual([saved.mode, saved.reviewTrust], ["ask", "corroborated"]);
    assert.equal(claims.board().tasks[0].claim, null);
  } finally {
    db.close();
  }
});

test("a request whose task moved since is the project's it was made in: Off says so in both projects, and closes it only there", () => {
  const db = openDb(":memory:");
  try {
    const ws = new WorkingState(db);
    const claims = new WorkClaims(db, ws, {
      access: new AgentAccess(db),
      projectOf: (workspace) => workspace,
      sessionNow: async (p) => ({ workspace: p.workspace }),
      clock: () => 1_000_000,
    });
    claims.setSettings(P, { mode: "ask" });
    claims.setSettings(OTHER, { mode: "ask" });
    const add = (id: string, project: string) => ws.create([{ id, title: id, objective: "Do it.", acceptance: ["It works"], project }]);
    const ask = (id: string, workspace: string) => {
      const principal = { kind: "agent-session" as const, agent: "claude", sessionId: id, workspace, evidence: [], trust: "corroborated" as const };
      const answer = claims.claim({ principal, integration: "claude", request: "ask-" + id }, id);
      assert.equal(answer.ok && answer.state, "pending-approval");
    };
    const waiting = () =>
      claims
        .board()
        .tasks.filter((t) => t.requests.length)
        .map((t) => t.id)
        .sort();
    add("moved", P);
    ask("moved", P);
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...record } = ws.task("moved")!;
    ws.update({ ...record, project: OTHER }, revision);
    add("stayed", OTHER);
    ask("stayed", OTHER);
    assert.deepEqual(waiting(), ["moved", "stayed"]);

    // Where the task is now: the request made there closes, and the other one isn't said to.
    assert.deepEqual(modeEffects(claims.board(), OTHER, "off"), [
      "1 claim request waiting for you closes.",
      "1 claim request on a task in this project is from before the task’s last edit. It closes only if the task was in this project then.",
    ]);
    claims.setSettings(OTHER, { mode: "off" });
    assert.deepEqual(waiting(), ["moved"]);

    // Where it was made: no task is left there, and that nothing ends would be wrong.
    assert.deepEqual(modeEffects(claims.board(), P, "off"), [
      "1 claim request on a task outside this project is from before the task’s last edit. It closes only if the task was in this project then.",
    ]);
    claims.setSettings(P, { mode: "off" });
    assert.deepEqual(waiting(), []);
  } finally {
    db.close();
  }
});

test("requests from before an edit are counted apart from those that surely close, and don't change the other effects", () => {
  const tasks = [
    task("edited", { revision: 3, claim: claim("owner-approved"), requests: [1, 2, 3].map((revision) => ({ id: "r" + revision, revision })) }),
    task("away", { revision: 2, requests: [{ id: "a", revision: 1 }], offers: [{ id: "o", from: "owner" }] }, OTHER),
    task("nowhere", { revision: 2, requests: [{ id: "n", revision: 1 }] }, null),
  ];
  assert.deepEqual(modeEffects(board("ask", tasks, { designations: [role(P, "live")] }), P, "off"), [
    "1 live claim ends.",
    "1 claim request waiting for you closes.",
    "2 claim requests on tasks in this project are from before the task’s last edit. Each closes only if its task was in this project then.",
    "2 claim requests on tasks outside this project are from before the task’s last edit. Each closes only if its task was in this project then.",
    "1 role ends, with any review under way.",
    "Turning agents on again doesn’t bring roles back.",
  ]);
  // Ask and Allow close no request, wherever it was made.
  assert.deepEqual(modeEffects(board("ask", tasks), P, "allow"), ["Nothing under way ends.", "3 claim requests already waiting still wait for you."]);
});

test("leaving Allow ends only the claims that took effect without the owner, and entering it ends nothing", () => {
  assert.deepEqual(modeEffects(board("allow", busy), P, "ask"), [
    "2 live claims that took effect without your approval end.",
    "1 completion proposal on them can’t be confirmed any more.",
    "1 claim you approved continues.",
    "1 claim request already waiting still waits for you.",
  ]);
  assert.deepEqual(modeEffects(board("allow", []), P, "ask"), ["No claim is live here now, so nothing ends."]);
  // A request made under Ask isn't approved by the change.
  assert.deepEqual(modeEffects(board("ask", busy), P, "allow"), ["Nothing under way ends.", "1 claim request already waiting still waits for you."]);
  assert.deepEqual(modeEffects(board("off", [], { designations: [role(P, "ended")] }), P, "ask"), [
    "Nothing under way ends.",
    "Roles that ended here don’t come back. Give them again where you want them.",
  ]);
});

test("the setting a project has already changes nothing, and one never set is Off", () => {
  assert.deepEqual(modeEffects(board("ask", busy), P, "ask"), []);
  assert.deepEqual(modeEffects(board("ask", busy), "C:\\synthetic\\unset", "off"), []);
  assert.deepEqual(modeEffects(board("ask", busy), "C:\\synthetic\\unset", "ask"), ["Nothing under way ends."]);
});

test("an engine from before offers and roles is read without them", () => {
  const { claim: held, requests } = task("old", { claim: claim("owner-approved") });
  const older = { tasks: [{ id: "old", project: P, claim: held, requests }], projects: [{ project: P, mode: "ask" }] } as unknown as Board;
  assert.deepEqual(modeEffects(older, P, "off"), ["1 live claim ends."]);
  assert.equal(offersEffect(older, P), null);
});

test("Team and claims Off both disclose automatic placement shutdown and waiting suggestions", () => {
  for (const organize of ["suggest", "auto"] as const) {
    const current = board("ask", [], { projects: [{ project: P, mode: "ask", team: "ask", organize }] });
    for (const effects of [modeEffects(current, P, "off"), teamEffects("off", "ask", null, organize)]) {
      assert.match(effects.join(" "), /Session placement turns off.*Suggestions that wait are dropped.*Sessions stay/);
      assert.doesNotMatch(effects.join(" "), /nothing ends/);
    }
    assert.doesNotMatch(modeEffects(current, P, "allow").join(" "), /turns off/);
  }
});

test("returning offers to the owner says which offers end, only while a designated session may offer", () => {
  const led = { id: "led", from: { session: "claude:lead", designation: "d" } };
  const set = (offers: string, mode = "allow") => ({ projects: [{ project: P, mode, offers }] });
  const tasks = [task("a", { offers: [led, { id: "own", from: "owner" }, { id: "plan", from: "plan" }] }), task("b", { offers: [led] }, OTHER)];
  assert.equal(offersEffect(board("allow", tasks, set("designated")), P), "Returning offers to you alone ends the 1 open offer such a session made.");
  assert.match(offersEffect(board("allow", [], set("designated")), P) ?? "", /It has none now\./);
  assert.equal(offersEffect(board("allow", tasks, set("owner")), P), null);
  assert.equal(offersEffect(board("off", tasks, set("designated", "off")), P), null);
});

test("a project known only by its settings or its guidelines is listed, last, and an engine without roles breaks nothing", () => {
  const layout = { tasks: {}, sessions: {} };
  const older = { tasks: [], projects: [{ project: P, mode: "off" }] } as unknown as Board;
  const sessions = [{ key: "claude:one", agent: "claude", sessionId: "one", state: "idle", title: "One", updatedAt: 1 }] as unknown as SessionView[];
  const view = workspace(older, sessions, [], layout, {}, [], 1, [OTHER, P]);
  assert.deepEqual(
    view.projects.map((p) => p.id),
    [P, OTHER],
  );
  assert.equal(view.streams.length, 2, "each has a place for its tasks");
  assert.deepEqual(
    view.unassigned.map((s) => s.key),
    ["claude:one"],
  );
  assert.deepEqual(
    workspace(older, [], [], layout).projects.map((p) => p.id),
    [P],
  );
});
