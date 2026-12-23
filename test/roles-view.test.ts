// The roles panel against the engine that is actually running (web/src/roles-view.ts). The page is served from disk,
// so a rebuilt page can meet an engine started before designations existed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { ROLES_NEED_RESTART, rolesFor, rolesSupported } from "../web/src/roles-view.ts";

// The board as the engine before designations answered it: board/1 with tasks, counts and projects, and nothing else.
const BEFORE = {
  schema: "board/1",
  at: 1,
  tasks: [{ id: "a", project: "p", claim: null, notes: [], proposal: null }],
  counts: { ready: 1, blocked: 0 },
  projects: [{ project: "p", mode: "allow" }],
};

test("a board from an engine without designations is not given to the roles panel", () => {
  assert.equal(rolesSupported(BEFORE), false);
  assert.equal(rolesSupported({ ...BEFORE, roles: [] }), false, "roles alone");
  assert.equal(rolesSupported({ ...BEFORE, designations: [] }), false, "designations alone");
  assert.equal(rolesSupported({ ...BEFORE, roles: {}, designations: "none" }), false, "not lists");
  assert.equal(rolesSupported(null), false);
  assert.equal(rolesSupported(undefined), false);
  assert.match(ROLES_NEED_RESTART, /Restart Agent Connector/);
});

test("a board with roles and designations, even empty, is", () => {
  assert.equal(rolesSupported({ ...BEFORE, roles: [], designations: [] }), true);
});

test("a role that is part of Team is offered only in a project the engine names for it", () => {
  const leader = { id: "leader", label: "Leader" };
  const team = { id: "leader-2", label: "Team leader", team: true as const };
  const reviewer = { id: "reviewer", label: "Reviewer" };
  const ids = (board: Parameters<typeof rolesFor>[0], project: string) => rolesFor(board, project).map((r) => r.id);
  // Team off everywhere: the board lists no Team role and names no project, and every role listed is offered.
  assert.deepEqual(ids({ roles: [leader, reviewer] }, "p"), ["leader", "reviewer"]);
  // Team on in q only: q is offered the Team role, p is not, and neither is a project the board doesn't name.
  const mixed = { roles: [leader, team, reviewer], teamRoles: { q: ["leader-2"] } };
  assert.deepEqual(ids(mixed, "q"), ["leader", "leader-2", "reviewer"]);
  assert.deepEqual(ids(mixed, "p"), ["leader", "reviewer"]);
  assert.deepEqual(ids(mixed, ""), ["leader", "reviewer"]);
  // Only the roles named for the project, and never by a name the map merely inherits.
  assert.deepEqual(ids({ roles: [leader, team, { id: "planner", label: "Planner", team: true as const }], teamRoles: { q: ["planner"] } }, "q"), [
    "leader",
    "planner",
  ]);
  assert.deepEqual(ids(mixed, "constructor"), ["leader", "reviewer"]);
  assert.deepEqual(ids(mixed, "__proto__"), ["leader", "reviewer"]);
  // A Team role listed with no project named (an engine that says nothing per project) is offered nowhere.
  assert.deepEqual(ids({ roles: [leader, team, reviewer] }, "q"), ["leader", "reviewer"]);
});

test("both role pickers offer a project only its own roles: neither lists the board's roles directly", () => {
  for (const file of ["BoardRoles.tsx", "ScopeControls.tsx"]) {
    const source = readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
    assert.match(source, /rolesFor\(board, project\)/, file);
    assert.doesNotMatch(source, /board\.roles\b/, file);
  }
});
