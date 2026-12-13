import test from "node:test";
import assert from "node:assert/strict";
import type { Board, BoardTask, SessionView, ReviewView, RequestView } from "../src/api-types.ts";
import { workspace, placementKey, latestReview, activityOf, needsOwner } from "../web/src/workspace.ts";
const layout = { tasks: {}, sessions: {} };
const session = (key: string, change: Partial<SessionView> = {}) =>
  ({ key, agent: "other", sessionId: key.split(":")[1], state: "running", title: "Review", cwd: "/same", updatedAt: 99, ...change }) as SessionView;
const review = (change: Partial<ReviewView> = {}) =>
  ({ id: "r", task: "a", proposal: "p", revision: 2, claim: "c", state: "active", reviewer: "other:r", counts: null, takenAt: 10, ...change }) as ReviewView;
const task = (change: Partial<BoardTask> = {}) =>
  ({
    id: "a",
    project: "/one/same",
    createdAt: 1,
    column: "in_progress",
    notes: [],
    offers: [],
    requests: [],
    endedClaims: [],
    endedOffers: [],
    earlierReviews: [],
    ...change,
  }) as BoardTask;
const board = (...tasks: BoardTask[]) => ({ tasks, projects: [], designations: [] }) as unknown as Board;
const proposed = (reviews: ReviewView[]) =>
  task({
    claim: { id: "c", holder: "other:h", acquiredAt: 1 } as BoardTask["claim"],
    proposal: { id: "p", revision: 2, claim: "c", reviews, at: 3, confirmationNeeds: "needs-approving-review" } as BoardTask["proposal"],
  });
test("only a fresh integration signal animates a listed, unpaused session", () => {
  const rows = [
    session("other:recent"),
    session("other:expired", { executionUntil: 100 }),
    session("other:waiting", { executionUntil: 200 }),
    session("other:card", { executionUntil: 200 }),
    session("other:live", { executionUntil: 200 }),
  ];
  rows[2].state = "waiting";
  const v = workspace(board(), rows, [{ agent: "other", sessionId: "card", kind: "permission" } as RequestView], layout, {}, [], 100);
  assert.deepEqual(
    v.activeSessions.map((s) => s.key),
    ["other:live"],
  );
  assert.equal(v.liveLabel("other:recent"), "Unknown");
  assert.equal(v.liveLabel("other:missing"), "Unknown");
});
test("native parents and display links stay distinct from claims, reviewers, names and folders", () => {
  const t = proposed([review()]);
  const rows = [session("other:h"), session("other:r"), session("other:loose"), session("other:sub", { parentKey: "other:h" })];
  const v = workspace(board(t, task({ id: "b", project: "/two/same" })), rows, [], {
    ...layout,
    tasks: { [placementKey(t)]: { stream: "Integration", milestone: "One" } },
  });
  assert.equal(v.projects.length, 2);
  assert.equal(v.tasks[0].milestone, "One");
  assert.equal(v.tree.parentOf.get("other:sub"), "other:h");
  assert.equal(v.tree.parentOf.has("other:r"), false);
  assert.equal(v.displayStream(v.sessions[2]), undefined);
  assert.equal(v.displayStream(v.sessions[3]), v.tasks[0].stream);
  assert.deepEqual(v.tasks[0].participants, ["other:h"]);
  assert.equal(v.tasks[0].project, t.project);
});
test("a new proposal at the same revision invalidates previous activity, with no double counting", () => {
  const current = review(),
    earlier = review({ id: "old", proposal: "old" }),
    other = review({ id: "other", revision: 1 });
  const v = workspace(board(proposed([current])), [session("other:r", { executionUntil: 200 })], [], layout, {}, [], 100);
  assert.equal(v.workingReviewers([earlier, other]).size, 0);
  assert.equal(v.workingReviewers([current, current]).size, 1);
  const idle = workspace(board(proposed([current])), [], [], layout);
  assert.equal(idle.workingReviewers([current]).size, 0);
  assert.equal(idle.label("other:r"), "other:r");
});
test("review history never replaces the latest verdict, empty notes stay out of activity", () => {
  const yes = review({ state: "approved", counts: true }),
    ended = review({ id: "ended", state: "lapsed" });
  const t = proposed([yes, ended]);
  t.notes = [{ seq: 1, at: 3, text: null, progress: null, report: null, blockedOn: null }];
  t.context = { confirmed: null, history: [ended, yes, review({ id: "old", proposal: "old", state: "changes-requested", counts: false })], more: true };
  const v = workspace(board(t), [], [], layout);
  assert.equal(v.reviews.length, 3);
  assert.equal(latestReview(v.tasks[0]), yes);
  assert.deepEqual(
    activityOf(v.tasks, v.reviews)
      .filter((e) => e.kind === "Tasks")
      .map((e) => e.text),
    ["Proposed completion", "Claimed task"],
  );
  assert.equal(needsOwner(v.tasks[0]), false);
  assert.equal(needsOwner({ ...v.tasks[0], reviewDisagreement: true }), true);
});
