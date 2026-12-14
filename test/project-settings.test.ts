// What the Workbench says a change of a project's settings would do, before the owner makes it
// (web/src/project-settings.ts), and the projects it can be made for. What the engine does is tested in
// test/working-claims.test.ts and test/working-offers.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Board, SessionView } from "../src/api-types.ts";
import { modeEffects, offersEffect } from "../web/src/project-settings.ts";
import { workspace } from "../web/src/workspace.ts";

const P = "C:\\synthetic\\alpha";
const OTHER = "C:\\synthetic\\beta";
const task = (id: string, change: object = {}, project: string | null = P) => ({
  ...{ id, title: id, project, createdAt: 1, column: "ready", claim: null, proposal: null, requests: [], offers: [], endedOffers: [] },
  ...{ notes: [], endedClaims: [], earlierReviews: [], ...change },
});
const claim = (basis: string) => ({ id: "c-" + basis, holder: "claude:one", basis, acquiredAt: 1 });
const board = (mode: string, tasks: object[], more: object = {}) =>
  ({ tasks, projects: [{ project: P, mode, offers: "owner" }], designations: [], roles: [], ...more }) as unknown as Board;

const busy = [
  task("auto", { claim: claim("allow-corroborated"), proposal: { id: "p", confirmationNeeds: null } }),
  task("auto-2", { claim: claim("allow-corroborated") }),
  task("approved", { claim: claim("owner-approved") }),
  task("asked", { requests: [{ id: "r" }] }),
  task("offered", { offers: [{ id: "o", from: "owner" }] }),
  task("elsewhere", { claim: claim("allow-corroborated"), requests: [{ id: "r2" }], offers: [{ id: "o2", from: "owner" }] }, OTHER),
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

test("returning offers to the owner says which offers end, only while a designated session may offer", () => {
  const led = { id: "led", from: { session: "claude:lead", designation: "d" } };
  const set = (offers: string, mode = "allow") => ({ projects: [{ project: P, mode, offers }] });
  const tasks = [task("a", { offers: [led, { id: "own", from: "owner" }] }), task("b", { offers: [led] }, OTHER)];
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
