// The roles panel against the engine that is actually running (web/src/roles-view.ts). The page is served from disk,
// so a rebuilt page can meet an engine started before designations existed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ROLES_NEED_RESTART, rolesSupported } from "../web/src/roles-view.ts";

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
