// The roles panel against the engine that is actually running (web/src/roles-view.ts). The page is served from disk,
// so a rebuilt page can meet an engine started before designations existed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { roleEndEffects, afterGrant, changeRole, roleSession, ROLES_NEED_RESTART, rolesFor, rolesSupported } from "../web/src/roles-view.ts";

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

const typed = { project: "one", typed: "  sample:missing  ", picked: "", role: "reviewer" };
const picked = { ...typed, picked: "sample:listed", typed: "" };

test("a role request trims the submitted key only, rejects malformed input and rechecks current candidates", () => {
  const offered = new Set([picked.picked]);
  assert.equal(roleSession(typed, offered), "sample:missing");
  assert.equal(typed.typed, "  sample:missing  ");
  assert.equal(roleSession({ ...picked, typed: "bad key" }, offered), "");
  assert.equal(roleSession(picked, offered), picked.picked);
  offered.clear();
  assert.equal(roleSession(picked, offered), "");
});

test("refused, failed and unconfirmed role changes retain the exact input and selection", async () => {
  const refused = await changeRole("live", async () => ({ ok: true, result: { state: "ended", reason: "designation-ended" } }));
  const failed = await changeRole("live", async () => {
    throw new Error("Session isn't listed.");
  });
  assert.deepEqual(refused, { applied: false, reason: "Not applied (ended) · designation ended" });
  assert.deepEqual(failed, { applied: false, reason: "Session isn't listed." });
  for (const result of [
    refused,
    failed,
    await changeRole("live", async () => ({ ok: false, result: { state: "live" } })),
    await changeRole("live", async () => ({ ok: true, result: { state: "ended" } })),
    await changeRole("ended", async () => ({ ok: true, result: { state: "ended", reason: "designation-ended" } })),
  ]) {
    assert.equal(result.applied, false);
    for (const draft of [typed, picked]) assert.equal(afterGrant(draft, draft, result), draft);
  }
});

test("an applied role or exclusive replacement clears only its submitted draft and keeps the role", async () => {
  const sent = Promise.withResolvers<{ ok: true; result: { state: string; replaced: string[] } }>();
  const waiting = changeRole("live", () => sent.promise);
  const newer = [{ ...typed }, { ...typed, project: "two" }, { ...typed, role: "leader" }, picked, { ...typed, typed: "sample:new" }];
  sent.resolve({ ok: true, result: { state: "live", replaced: ["old-holder"] } });
  const result = await waiting;
  assert.equal(result.applied, true);
  for (const draft of [typed, picked]) assert.deepEqual(afterGrant(draft, draft, result), { ...draft, typed: "", picked: "" });
  for (const edit of newer) assert.equal(afterGrant(edit, typed, result), edit);
  assert.deepEqual(await changeRole("ended", async () => ({ ok: true, result: { state: "ended" } })), { applied: true });
});

test("a role ending explains lost work by action and distinguishes replacement from removal", () => {
  const lead = [{ actions: [{ action: "offer" }, { action: "oversee" }, { action: "propose" }] }];
  assert.match(roleEndEffects(lead), /Open offers.*cancelled.*claims stay.*loses its leader/);
  assert.match(roleEndEffects(lead, ["offer", "propose"]), /Open offers.*transfers only if.*Before plan approval.*Otherwise the run loses its leader/);
  const withoutLeadership = roleEndEffects(lead, ["offer"]);
  assert.match(withoutLeadership, /loses its leader/);
  assert.doesNotMatch(withoutLeadership, /transfers/);
  const review = roleEndEffects([{ actions: [{ action: "review" }] }]);
  assert.match(review, /Reviews in progress.*end.*verdicts stand/);
  assert.doesNotMatch(review, /leader|offers/);
});
