import test from "node:test";
import assert from "node:assert/strict";
import type { Board, BoardTask, SessionView, ReviewView, RequestView, PlanRun, WorkstreamsSnapshot } from "../src/api-types.ts";
import { planStatus, planBlocked, planOpen } from "../web/src/workspace.ts";
import { workspace, viewAt, boardRedirect, sessionUrl, placementKey, latestReview, activityOf, needsOwner, workSummary } from "../web/src/workspace.ts";
import { criteriaAt, findingCriterion, matchesProposal, readableNotes, reportTarget, verdictBody } from "../web/src/report-view.ts";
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
const project = "/one/same";
function planning(cards: BoardTask[], planRuns?: PlanRun[]) {
  const snapshot = {
    schema: "workstreams/1",
    revision: 1,
    matches: [],
    bindings: [],
    sessions: [],
    suggestions: [],
    workstreams: ["closed", "empty", "mixed", "cancelled", "finished"].map((id, position) => ({
      id,
      name: id,
      state: "active",
      project,
      position,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      archivedAt: null,
    })),
    tasks: cards.map((t) => ({ project, task: t.id, createdAt: t.createdAt, at: 1, applies: true, workstream: t.id.split("-")[0], milestone: "Release" })),
  } satisfies WorkstreamsSnapshot;
  return workspace({ ...board(...cards), planRuns }, [], [], snapshot);
}
const row = (id: string, column: BoardTask["column"]) => task({ id, column });
test("planning counts preserve history, distinguish closure from completion and reopen for selection, sorting and folding", () => {
  const rows = [
    row("closed-1", "done"),
    row("closed-2", "cancelled"),
    row("cancelled", "cancelled"),
    row("finished", "done"),
    row("mixed-1", "done"),
    row("mixed-2", "done"),
    row("mixed-3", "done"),
    row("mixed-4", "cancelled"),
    row("mixed-5", "cancelled"),
    row("mixed-6", "ready"),
    task({ id: "mixed-7", claim: { holder: "other:h" } as BoardTask["claim"] }),
  ];
  const v = planning(rows);
  assert.deepEqual(
    v.streams.map((s) => s.id),
    ["empty", "mixed", "closed", "cancelled", "finished"],
  );
  assert.equal(v.firstStream.id, "mixed");
  assert.equal(v.plan("mixed").label, "3 of 5 done · 2 cancelled");
  assert.equal(v.scope("mixed").filter(planOpen).length, 2);
  assert.equal(v.plan("empty").state, "empty");
  assert.equal(v.plan("empty").settled, false);
  assert.equal(v.plan("cancelled").state, "cancelled");
  assert.equal(v.plan("cancelled").total, 0);
  assert.equal(v.plan("finished").state, "completed");
  assert.equal(v.plan("closed").state, "closed");
  assert.equal(v.plan("closed").milestones.get("Release")?.settled, true);
  assert.equal(v.plan("mixed").milestones.get("Release")?.label, v.plan("mixed").label);
  const finished = planning([...rows.slice(0, -2), row("mixed-6", "done"), row("mixed-7", "done")]);
  assert.equal(finished.plan("mixed").label, "Closed · 5 of 5 done · 2 cancelled");
  assert.equal(finished.settled("mixed"), true);
  assert.equal(finished.scope("mixed").length, 7);
  const reopened = planning([row("closed-1", "done"), row("closed-2", "ready")]);
  assert.equal(reopened.firstStream.id, "closed");
  assert.equal(reopened.plan("closed").milestones.get("Release")?.settled, false);
});
test("paused, proposed and active Team work stay visible independently of planned totals, including an empty scope", () => {
  const run: PlanRun = { id: "r", project, stream: "closed", state: "paused", stalled: false, proposed: false, work: [] };
  const cards = [row("closed", "done"), row("cancelled", "cancelled"), row("finished", "done")];
  const v = planning(cards, [run, { ...run, id: "p", stream: "empty", state: "running", proposed: true }, { ...run, id: "u", stream: null, stalled: true }]);
  assert.equal(v.firstStream.id, "closed");
  assert.equal(v.plan("closed").label, "1 of 1 done · Team paused");
  assert.equal(v.settled("closed"), false);
  assert.match(v.plan("empty").label, /Plan awaiting approval/);
  assert.equal(v.settled("finished"), true);
  assert.equal(v.settled("cancelled"), true);
  assert.equal(v.projectRuns(project).length, 3);
  assert.equal(planning(cards, [{ ...run, state: "ended" }]).settled("closed"), true);
  assert.equal(planning(cards, [{ ...run, project: "different" }]).settled("closed"), true);
});
test("owner decisions and pending proposals survive full meters, while closed review history does not hold work open", () => {
  const held = task({ id: "mixed", column: "done", requests: [{}] as BoardTask["requests"] });
  assert.equal(planning([held]).settled("mixed"), false);
  const reviewing = { ...proposed([review({ task: "mixed" })]), id: "mixed" };
  const v = planning([reviewing]);
  assert.equal(planStatus(v.tasks[0]), "In review");
  assert.equal(v.settled("mixed"), false);
  const run: PlanRun = {
    id: "r",
    project,
    stream: "mixed",
    state: "running",
    stalled: false,
    proposed: false,
    work: [{ task: "mixed", reserved: true, queued: false, listed: null, needsOwner: [] }],
  };
  const confirmable = { ...reviewing, proposal: { ...reviewing.proposal!, confirmationNeeds: null } };
  assert.equal(planning([confirmable]).decisions.length, 1, "ordinary owner acceptance");
  assert.equal(planning([confirmable], [run]).decisions.length, 0, "Team reviewer is working");
  assert.equal(planning([confirmable], [{ ...run, state: "ended" }]).decisions.length, 1, "an ended run leaves ordinary confirmation to the owner");
  assert.equal(planStatus(planning([{ ...proposed([]), id: "mixed" }]).tasks[0]), "Awaiting review");
  assert.equal(planning([task({ id: "mixed", column: "done", earlierReviews: [review({ state: "ended" })] })]).settled("mixed"), true);
});
test("waiting, blocked, unassigned and claimed tasks stay open. Only the engine can report a stall", () => {
  const cards = [
    row("mixed-a", "cancelled"),
    task({ id: "mixed-b", column: "waiting", waitingOn: ["mixed-a"] }),
    row("mixed-c", "blocked"),
    row("mixed-d", "ready"),
    task({ id: "mixed-e", claim: { holder: "other:h" } as BoardTask["claim"] }),
  ];
  const v = planning(cards);
  assert.deepEqual(
    v.tasks.map((t) => planStatus(t)),
    ["Cancelled", "Waiting on a cancelled task", "Blocked by owner", "Unassigned", "Claimed"],
  );
  assert.equal(planStatus(v.taskById("mixed-e"), false), "Claimed · No active turn reported");
  assert.equal(v.tasks.filter(planBlocked).length, 2);
  for (const item of cards.slice(1)) assert.equal(planning([item]).settled("mixed"), false);
  const work = { task: "mixed-e", reserved: true, queued: false, needsOwner: [], listed: { reason: "stalled", last: "work-open" } };
  const r: PlanRun = { id: "r", project, stream: "mixed", state: "running", proposed: false, stalled: false, work: [work] };
  const stalled = planning(cards, [r]);
  assert.match(planStatus(stalled.taskById("mixed-e")), /^Stalled/);
  assert.equal(stalled.plan("mixed").decisions, 1);
  const cleared = planning(cards, [{ ...r, work: [{ ...work, listed: null }] }]);
  assert.equal(planStatus(cleared.taskById("mixed-e")), "Claimed");
  assert.equal(cleared.plan("mixed").decisions, 0);
});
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
test("archiving keeps native branches together, preserves separate child choices and does not change assignments or reviews", () => {
  const sessions = [
    session("other:h", { executionUntil: 200 }),
    session("other:sub", { parentKey: "other:h", executionUntil: 200 }),
    session("other:r"),
    session("other:loose"),
    session("other:general", { project: "/app" }),
  ];
  const b = board(proposed([review()]));
  const view = (...hidden: string[]) => workspace(b, sessions, [], layout, Object.fromEntries(hidden.map((k) => [k, { hidden: true }])), [], 100);
  const v = view(...sessions.map((s) => s.key));
  assert.deepEqual(
    v.archived.map((s) => s.key),
    ["other:h", "other:r", "other:loose", "other:general"],
  );
  assert.equal(v.archiveOwner.get("other:sub"), "other:h");
  assert.equal(v.tree.parentOf.get("other:sub"), "other:h");
  assert.deepEqual(v.activeSessions, []);
  assert.deepEqual(v.members(v.tasks[0].stream), []);
  assert.deepEqual(v.unassigned, []);
  assert.deepEqual(v.general("/app"), []);
  assert.equal(v.running("other:h"), true);
  assert.equal(v.currentTask("other:h")?.id, "a");
  assert.equal(v.reviewFor("other:r")?.id, "r");
  const childOnly = view("other:sub");
  assert.deepEqual(
    childOnly.archived.map((s) => s.key),
    ["other:sub"],
  );
  assert.deepEqual(
    childOnly.activeSessions.map((s) => s.key),
    ["other:h"],
  );
  const restored = view();
  assert.deepEqual(restored.archived, []);
  assert.deepEqual(
    restored.members(restored.tasks[0].stream).map((s) => s.key),
    ["other:h"],
  );
  assert.deepEqual(
    restored.general("/app").map((s) => s.key),
    ["other:general"],
  );
  assert.deepEqual(
    restored.unassigned.map((s) => s.key),
    ["other:loose"],
  );
});

test("archiving only the middle of a native branch keeps its descendants together", () => {
  const sessions = [
    session("other:root", { executionUntil: 200 }),
    session("other:middle", { parentKey: "other:root" }),
    session("other:leaf", { parentKey: "other:middle", executionUntil: 200 }),
  ];
  const v = workspace(board(), sessions, [], layout, { "other:middle": { hidden: true } }, [], 100);
  assert.deepEqual(
    v.archived.map((s) => s.key),
    ["other:middle"],
  );
  assert.equal(v.archiveOwner.get("other:root"), undefined);
  assert.equal(v.archiveOwner.get("other:leaf"), "other:middle");
  assert.deepEqual(
    v.activeSessions.map((s) => s.key),
    ["other:root"],
  );
  assert.equal(v.running("other:leaf"), true);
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
test("a card lists only notes with something to read", () => {
  const empty = { seq: 1, at: 3, text: null, progress: null, report: null, blockedOn: null };
  const said = { ...empty, seq: 2, text: "Half done." };
  const moved = { ...empty, seq: 3, progress: "in_progress" as const };
  const reported = { ...empty, seq: 4, report: { schema: "report/1" as const, revision: 1, summary: "So far" } };
  assert.deepEqual(readableNotes([reported, moved, said, empty]), [reported, moved, said]);
  assert.deepEqual(readableNotes([empty]), []);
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
  for (const empty of [true, false, undefined]) {
    assert.equal(viewAt(new URL("?view=board", root), empty), "workspace");
    assert.equal(viewAt(new URL("?view=board-legacy", root), empty), "workspace");
  }
  for (const view of ["board", "board-legacy"]) {
    const url = new URL("?view=" + view + "&session=sample%3Aa%2Bb&theme=dark#plan", root);
    const redirected = boardRedirect(url.href);
    assert.ok(redirected);
    assert.equal(redirected.searchParams.get("view"), "workspace");
    assert.equal(redirected.searchParams.get("theme"), "dark");
    assert.equal(redirected.searchParams.get("session"), key);
    assert.equal(redirected.hash, "#plan");
    assert.equal(boardRedirect(redirected.href), null);
  }
  for (const url of [root, empty, workspace, chat, legacy, new URL("?view=board-other", root)]) assert.equal(boardRedirect(url.href), null);
  for (const v of ["stats", "messages"]) assert.equal(viewAt(new URL("?view=" + v, root), true), v);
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

const keys = (rows: { key: string }[]) => rows.map((s) => s.key);
const claim = (holder: string, id = "c") => ({ id, holder, acquiredAt: 1 }) as BoardTask["claim"];
const ended = (holder: string, id: string) =>
  ({ id, holder, acquiredAt: 1, endedAt: 2, reason: "released", notes: [] }) as unknown as BoardTask["endedClaims"][number];

test("a session with a known project and no workstream is general to that project; only an unresolved one is unassigned", () => {
  const rows = [
    session("other:app", { project: "/app" }),
    session("other:tree", { project: "/app", cwd: "/elsewhere/worktree" }),
    session("other:tool", { project: "/tool" }),
    session("other:none", { project: null }),
    session("other:old"), // an engine that names no project
    session("other:sub", { parentKey: "other:none", project: "/app" }),
    session("other:child", { parentKey: "other:app", project: null }),
    session("other:hidden", { project: "/archive" }),
  ];
  const v = workspace(board(), rows, [], layout, { "other:hidden": { hidden: true } }, [{ root: "/app", display: "App" }]);
  // Projects: the registered one first, then each one a shown session is placed in. An archived session adds none.
  assert.deepEqual(
    v.projects.map((p) => p.id),
    ["/app", "/tool"],
  );
  // That order follows the projects' names: it stays put when another session becomes the most recent.
  const more = [session("other:z", { project: "/zeta" }), session("other:b", { project: "/Beta" }), ...rows];
  for (const list of [more, more.toReversed()])
    assert.deepEqual(
      workspace(board(), list, [], layout, { "other:hidden": { hidden: true } }, [{ root: "/app", display: "App" }]).projects.map((p) => p.id),
      ["/app", "/Beta", "/tool", "/zeta"],
    );
  assert.deepEqual(keys(v.general("/app")), ["other:app", "other:tree"]);
  assert.deepEqual(keys(v.general("/tool")), ["other:tool"]);
  assert.deepEqual(keys(v.unassigned), ["other:none", "other:old"]);
  // A subordinate session goes where its top session goes, whatever its own folder.
  assert.equal(v.displayProject(v.sessions[5]), undefined);
  assert.equal(v.displayProject(v.sessions[6]), "/app");
  // Every top session that is shown is in exactly one place.
  const placed = [...v.projects.flatMap((p) => keys(v.general(p.id))), ...keys(v.unassigned)];
  assert.deepEqual(placed.toSorted(), keys(v.tree.roots.filter((s) => !s.archived)).toSorted());
  // The folder's name decides nothing: only the engine's project id does.
  const named = workspace(board(), [session("other:x", { cwd: "/app", title: "App" })], [], layout, {}, [{ root: "/app", display: "App" }]);
  assert.deepEqual(keys(named.unassigned), ["other:x"]);
  assert.deepEqual(keys(named.general("/app")), []);
});

test("the owner's placements win over every automatic one, and an explicit Unassigned stays unassigned", () => {
  const t = task({ id: "a", project: "/app", claim: claim("other:h") });
  const stream = JSON.stringify(["/app", "Task plan"]);
  const rows = [
    session("other:h", { project: "/app" }),
    session("other:moved", { project: "/tool" }),
    session("other:out", { project: "/app" }),
    session("other:stale", { project: "/app" }),
    session("other:kid", { parentKey: "other:out", project: "/app" }),
  ];
  const sessions = { "other:h": "", "other:moved": stream, "other:out": "", "other:stale": JSON.stringify(["/app", "Removed"]) };
  const v = workspace(board(t), rows, [], { tasks: {}, sessions });
  assert.equal(v.displayStream(v.sessions[0]), "", "a holder the owner set aside is not pulled back by its claim");
  assert.equal(v.displayStream(v.sessions[1]), stream);
  assert.deepEqual(keys(v.unassigned), ["other:h", "other:out"]);
  assert.equal(v.displayProject(v.sessions[4]), undefined, "a subordinate session follows its top session out of the project");
  // A placement naming a workstream that no longer exists is ignored, as before: the session is placed automatically.
  assert.deepEqual(keys(v.general("/app")), ["other:stale"]);
  assert.deepEqual(keys(v.general("/tool")), []);
});

test("a workstream follows current claims and reviews only; ended work leaves a session general to its project", () => {
  const a = task({ id: "a", project: "/app", claim: claim("other:two", "c1"), endedClaims: [ended("other:past", "e1")] });
  const b = task({ id: "b", project: "/app", claim: claim("other:two", "c2") });
  const c = task({
    id: "c",
    project: "/app",
    column: "done",
    claim: claim("other:split", "c3"),
    endedClaims: [ended("other:now", "e4")],
    context: { confirmed: { id: "p9", revision: 1, reportedBy: "other:reporter", reviews: [] }, history: [], more: false } as unknown as BoardTask["context"],
  });
  const d = task({ id: "d", project: "/app", claim: claim("other:now", "c4") });
  const e = task({ id: "e", project: "/app", claim: claim("other:split", "c5") });
  const tasks = {
    [placementKey(a)]: { stream: "One", milestone: "M" },
    [placementKey(b)]: { stream: "One", milestone: "M" },
    [placementKey(c)]: { stream: "Two", milestone: "M" },
    [placementKey(d)]: { stream: "One", milestone: "M" },
    [placementKey(e)]: { stream: "One", milestone: "M" },
  };
  const rows = ["two", "past", "split", "now", "reporter"].map((id) => session("other:" + id, { project: "/app" }));
  const v = workspace(board(a, b, c, d, e), rows, [], { tasks, sessions: {} });
  const one = JSON.stringify(["/app", "One"]);
  const at = (id: string) => v.displayStream(v.sessions.find((s) => s.key === "other:" + id)!);
  assert.equal(v.currentTask("other:two"), undefined, "two claims still animate no task");
  assert.equal(at("two"), one, "two current claims in one workstream");
  assert.equal(at("now"), one, "a current claim, whatever it held before");
  assert.equal(at("split"), undefined, "current claims in two workstreams name neither");
  assert.equal(at("past"), undefined, "an ended claim names no workstream");
  assert.equal(at("reporter"), undefined, "a confirmed report names no workstream");
  assert.deepEqual(keys(v.general("/app")), ["other:past", "other:split", "other:reporter"]);
  assert.deepEqual(keys(v.unassigned), []);
});

test("where the engine places a session in no project, its board records and live designations name one only if they agree", () => {
  const a = task({ id: "a", project: "/app", endedClaims: [ended("other:held", "e1"), ended("other:mixed", "e2")] });
  const b = task({ id: "b", project: "/tool", endedClaims: [ended("other:mixed", "e3"), ended("other:placed", "e4")] });
  const rows = [
    session("other:held", { project: null }),
    session("other:mixed", { project: null }),
    session("other:named", { project: null }),
    session("other:placed", { project: "/app" }),
    session("other:ended", { project: null }),
    session("other:bare", { project: null }),
  ];
  const designations = [
    { session: "other:named", project: "/tool", state: "live" },
    { session: "other:placed", project: "/tool", state: "live" },
    { session: "other:ended", project: "/tool", state: "ended" },
    { session: "other:held", project: "/app", state: "live" },
  ];
  const v = workspace({ tasks: [a, b], projects: [], designations } as unknown as Board, rows, [], layout);
  assert.deepEqual(keys(v.general("/app")), ["other:held", "other:placed"], "the engine's placement is never overridden by a record elsewhere");
  assert.deepEqual(keys(v.general("/tool")), ["other:named"]);
  assert.deepEqual(keys(v.unassigned), ["other:mixed", "other:ended", "other:bare"], "records in two projects, an ended designation, and nothing at all");
});

test("a session that only reviews stays with its reviews: never general, never unassigned", () => {
  const t = proposed([review()]);
  const earlier = task({ id: "b", project: "/one/same", earlierReviews: [review({ id: "r2", task: "b", reviewer: "other:r", state: "approved" })] });
  const lead = task({ id: "c", project: "/one/same", earlierReviews: [review({ id: "r3", task: "c", reviewer: "other:lead", state: "approved" })] });
  const rows = [
    session("other:h", { project: "/one/same" }),
    session("other:r", { project: "/one/same" }),
    session("other:lead", { project: "/one/same" }),
    session("other:helper", { parentKey: "other:lead", project: "/one/same" }),
    session("other:loose", { project: null }),
  ];
  const v = workspace(board(t, earlier, lead), rows, [], layout);
  // Its current review places it in that workstream, where the page lists it with the reviews.
  assert.equal(v.displayStream(v.sessions[1]), v.tasks[0].stream);
  assert.equal(v.reviewFor("other:r")?.id, "r");
  // With only an earlier review it has no workstream, and still isn't listed beside the working sessions.
  const idle = workspace(board(task({ ...t, proposal: null }), earlier, lead), rows, [], layout);
  assert.equal(idle.displayStream(idle.sessions[1]), undefined);
  assert.equal(idle.reviewFor("other:r")?.id, "r2");
  assert.equal(idle.displayProject(idle.sessions[1]), "/one/same");
  // A reviewer with sessions under it is a working session too: it is listed, with them, in its project. The
  // holder keeps its claim's workstream.
  assert.deepEqual(keys(idle.general("/one/same")), ["other:lead"]);
  assert.equal(idle.displayStream(idle.sessions[0]), idle.tasks[0].stream);
  assert.equal(idle.displayProject(idle.sessions[3]), "/one/same");
  assert.deepEqual(keys(idle.unassigned), ["other:loose"]);
});

test("a session holding claims is a working session whatever it reviewed: listed once, its tasks counted, none attributed", () => {
  const approved = (id: string, reviewer: string) => review({ id, task: "c", reviewer, state: "approved" });
  const a = task({ id: "a", title: "Alpha", project: "/app", claim: claim("other:two", "c1") });
  const b = task({ id: "b", title: "Beta", project: "/app", claim: claim("other:two", "c2") });
  const c = task({ id: "c", project: "/app", earlierReviews: [approved("r1", "other:two"), approved("r2", "other:split"), approved("r3", "other:rev")] });
  const d = task({ id: "d", project: "/app", claim: claim("other:split", "c4") });
  const e = task({ id: "e", project: "/app", claim: claim("other:split", "c5") });
  const f = task({
    id: "f",
    project: "/app",
    claim: claim("other:h", "c6"),
    proposal: {
      id: "p",
      revision: 2,
      claim: "c6",
      reviews: [review({ id: "r9", task: "f", claim: "c6", reviewer: "other:rev" })],
      at: 3,
      confirmationNeeds: "needs-approving-review",
    } as BoardTask["proposal"],
  });
  const tasks = Object.fromEntries([a, b, c, d, e, f].map((t) => [placementKey(t), { stream: t.id === "e" ? "Two" : "One", milestone: "M" }]));
  const rows = ["two", "split", "rev", "h"].map((id) => session("other:" + id, { project: "/app" }));
  const v = workspace(board(a, b, c, d, e, f), rows, [], { tasks, sessions: {} });
  const one = JSON.stringify(["/app", "One"]);
  const [two, split, rev] = v.sessions;

  // Two claims in one workstream and an earlier approval there: a member of it, once, with its review still listed.
  assert.equal(v.displayStream(two), one);
  assert.deepEqual(keys(v.members(one)), ["other:two", "other:h"]);
  assert.deepEqual(
    v.reviews.filter((r) => r.reviewer === "other:two").map((r) => r.id),
    ["r1"],
  );
  // Claims in two workstreams and an earlier approval: general to its project, not hidden with its review.
  assert.equal(v.displayStream(split), undefined);
  assert.deepEqual(keys(v.general("/app")), ["other:split"]);
  assert.deepEqual(keys(v.unassigned), []);
  // A session that only reviews is in the workstream of its current review, and still not among its members.
  assert.equal(v.displayStream(rev), one);
  assert.equal(keys(v.members(one)).includes("other:rev"), false);
  assert.deepEqual(keys(v.members(JSON.stringify(["/app", "Two"]))), []);

  // What its rows say: a claim holder with two current tasks. Activity is still attributed to one task or none.
  assert.deepEqual(
    v.holding("other:two").map((t) => t.id),
    ["a", "b"],
  );
  assert.deepEqual(
    v.currentTasks("other:two").map((t) => t.id),
    ["a", "b"],
  );
  assert.equal(v.currentTask("other:two"), undefined);
  assert.equal(workSummary(v.currentTasks("other:two")), "2 current tasks");
  assert.equal(workSummary(v.currentTasks("other:h")), f.title ?? workSummary([v.taskById("f")]));
  assert.equal(workSummary([v.taskById("a")]), "Alpha");
  assert.equal(workSummary(v.currentTasks("other:none")), "No current task");
  assert.deepEqual(v.holding("other:rev"), []);
  assert.deepEqual(
    v.currentTasks("other:rev").map((t) => t.id),
    ["f"],
  );

  // The owner's placements still decide, for these sessions as for any other.
  const placed = workspace(board(a, b, c, d, e, f), rows, [], { tasks, sessions: { "other:two": "", "other:split": one } });
  assert.deepEqual(keys(placed.unassigned), ["other:two"]);
  assert.deepEqual(keys(placed.members(one)), ["other:split", "other:h"]);
  assert.deepEqual(keys(placed.general("/app")), []);
});
test("only listed top sessions can be placed, even when a missing parent leaves a visible root", () => {
  const view = workspace(
    board(),
    [
      session("other:root"),
      session("other:orphan", { parentKey: null }),
      session("other:child", { parentKey: "other:root" }),
      session("other:missing", { parentKey: "other:absent" }),
    ],
    [],
    layout,
  );
  assert.ok(view.canPlaceSession("other:root"));
  for (const k of ["other:orphan", "other:child", "other:missing", "other:absent"]) assert.equal(view.canPlaceSession(k), false);
  assert.ok(view.tree.roots.some((t) => t.key === "other:orphan"));
});
