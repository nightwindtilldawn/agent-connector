import test from "node:test";
import assert from "node:assert/strict";
import type { Board, BoardTask, SessionView, ReviewView, RequestView } from "../src/api-types.ts";
import { workspace, viewAt, sessionUrl, placementKey, latestReview, activityOf, needsOwner } from "../web/src/workspace.ts";
import { criteriaAt, findingCriterion, matchesProposal, reportTarget, verdictBody } from "../web/src/report-view.ts";
import { openDb } from "../src/db.ts";
import { listSessions } from "../src/queries.ts";
import { RECENT_MS } from "../src/live.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { claudeIntegration } from "../src/messaging/integrations/claude.ts";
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

test("listSessions dates registry activity independently of writes and never upgrades recency into execution", () => {
  const db = openDb(":memory:");
  try {
    const integrations = new Integrations()
      .register(claudeIntegration())
      .register({ id: "log", workbench: { state: () => "running" } })
      .register({ id: "fallback" });
    const now = Date.now(),
      old = now - RECENT_MS * 3;
    const add = db.prepare("INSERT INTO sessions(key,agent,session_id,updated_at) VALUES(?,?,?,?)");
    for (const [agent, id, at] of [
      ["claude", "long", old],
      ["log", "fresh", now],
      ["log", "stale", old],
      ["fallback", "recent", now],
    ] as const)
      add.run(agent + ":" + id, agent, id, at);
    const read = (observedAt: number, waiting = new Set<string>()) =>
      new Map(
        listSessions(db, integrations, new Map([["long", { pid: 1, sessionId: "long", status: "running" as const, observedAt }]]), waiting).map((s) => [
          s.key,
          s,
        ]),
      );
    const first = read(now);
    assert.equal(first.get("claude:long")?.executionUntil, now + RECENT_MS);
    assert.equal(read(old).get("claude:long")?.executionUntil, undefined);
    assert.equal(read(now, new Set(["claude:long"])).get("claude:long")?.executionUntil, undefined);
    assert.equal(first.get("log:fresh")?.executionUntil, now + RECENT_MS);
    assert.equal(first.get("log:stale")?.executionUntil, undefined);
    assert.equal(first.get("fallback:recent")?.state, "running");
    assert.equal(first.get("fallback:recent")?.executionUntil, undefined);
  } finally {
    db.close();
  }
});
test("blocked progress belongs to the holder, not the reviewer of its proposal", () => {
  const r = review(),
    t = proposed([r]);
  t.column = "blocked";
  const v = workspace(
    board(t),
    ["other:r", "other:h"].map((id) => session(id, { executionUntil: 200 })),
    [],
    layout,
    {},
    [],
    100,
  );
  assert.equal(v.liveLabel("other:r"), "Working");
  assert.equal(v.liveLabel("other:h"), "Blocked");
  assert.equal(v.running("other:h"), false);
  assert.equal(v.workingReviewers([r]).size, 1);
});
test("the compact verdict follows the latest counting decision even after an advisory approval", () => {
  const changes = review({ id: "c", counts: true, state: "changes-requested" }),
    advice = review({ id: "a", counts: false, state: "approved" });
  const latest = (rows: ReviewView[]) => latestReview(workspace(board(proposed(rows)), [], [], layout).tasks[0]);
  assert.equal(latest([changes, advice]), changes);
  assert.equal(latest([advice]), advice);
  const yes = review({ id: "yes", counts: true, state: "approved" });
  assert.equal(latest([changes, advice, yes]), yes);
});

test("the landing page follows board availability and explicit session and workspace URLs round trip", () => {
  const root = new URL("http://localhost/?theme=dark");
  assert.equal(viewAt(root), "home");
  assert.equal(viewAt(root, true), null);
  assert.equal(viewAt(root, false), "workspace");
  const empty = sessionUrl(root.href, null, false);
  assert.equal(viewAt(empty, false), null);
  assert.equal(empty.searchParams.get("view"), "sessions");
  assert.equal(sessionUrl(empty.href, null, false).href, empty.href);
  const workspace = sessionUrl(empty.href, null, true);
  assert.equal(viewAt(workspace, true), "workspace");
  const key = "sample:a+b";
  const chat = sessionUrl(workspace.href, key, true);
  assert.equal(viewAt(chat, true), "workspace");
  assert.equal(chat.searchParams.get("session"), key);
  const legacy = sessionUrl(chat.href, key, false);
  assert.equal(viewAt(legacy, false), null);
  assert.equal(legacy.searchParams.get("theme"), "dark");
  for (const v of ["board", "stats", "messages"]) assert.equal(viewAt(new URL("?view=" + v, root), true), v);
});

test("a review body requires a verdict and the same task, proposal, claim and revision for current display", () => {
  const r = review({
    state: "approved",
    counts: false,
    review: { schema: "review/1", verdict: "approved", summary: "Checked", findings: [{ blocking: false, text: "Note", criterion: 0 }] },
  });
  const t = proposed([r]);
  assert.equal(verdictBody(r), r.review);
  assert.equal(verdictBody({ ...r, counts: null }), null);
  for (const state of ["active", "lapsed", "stale", "ended", "changes-requested"] as const) assert.equal(verdictBody({ ...r, state }), null);
  assert.equal(matchesProposal(t, t.proposal!, r), true);
  for (const change of [{ task: "other" }, { revision: 1 }, { proposal: "old" }, { claim: "previous" }]) {
    const stale = { ...r, ...change };
    assert.equal(matchesProposal(t, t.proposal!, stale), false);
    assert.equal(latestReview(workspace(board(proposed([stale])), [], [], layout).tasks[0]), undefined);
  }
});

test("missing historical criteria never borrow text from today's task", () => {
  const t = task({ revision: 4, acceptance: ["today"] });
  const r = review({ revision: 2 });
  assert.equal(criteriaAt(t, 4)?.[0], "today");
  assert.equal(findingCriterion(t, r, 0), "Criterion 1 of revision 2 · text unavailable");
  assert.deepEqual(reportTarget(t, 2).acceptance, []);
  t.context = { confirmed: null, history: [r], more: false, criteriaByRevision: { 2: ["then"] } };
  assert.equal(findingCriterion(t, r, 0), "Criterion 1 of revision 2 · then");
  assert.match(findingCriterion(t, r, 1), /unavailable/);
  assert.deepEqual(reportTarget(t, 2), { revision: 2, acceptance: ["then"] });
});
