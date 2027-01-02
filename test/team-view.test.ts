// The Team page (web/src/TeamPage.tsx, docs/team.md): what it says about its data, in each of its states; that it
// exists only where the owner turned Team on; that sample data shows only behind the development switch; and that
// its stylesheet places things with the design tokens and draws no colour of its own.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type ProjectWorkSettings, TEAM_MODES, type TeamTaskView, type TeamWake, WAKE_HOLDS, WAKE_REASONS, NEEDS_OWNER_REASONS } from "../src/api-types.ts";
import { oneConversation } from "../web/src/team-compose.ts";
import type { PlanSessionFacts, TeamEntry, TeamPageData, UpdateReport } from "../web/src/team-contract.ts";
import { SAMPLE_STATES, isSampleState, teamSample } from "../web/src/team-sample.ts";
import { SAMPLE_ONLY, act, loadTeam, sampleState } from "../web/src/team-source.ts";
import {
  clock,
  NEEDS_OWNER,
  WAKE_HOLD,
  absentParts,
  approvalText,
  arbitrationAs,
  askedFirst,
  canReassign,
  changedAfterApproval,
  changedText,
  conversation,
  criterionClaims,
  describeChange,
  firstLines,
  leaderChange,
  leaderMode,
  leaderState,
  needSession,
  needs,
  needsOwner,
  notices,
  isShort,
  pageParts,
  ROOM_WIDTHS,
  SHORT_ROOM,
  pageState,
  planBy,
  planTarget,
  reviewerRounds,
  runMeter,
  sessionFacts,
  sessionName,
  startLeaders,
  stoppedAs,
  streamRows,
  taskActs,
  taskState,
  teamShown,
  troubledTurns,
  turnsCounted,
  updateText,
  wakeFor,
  wakeHold,
  wakeRows,
  whyYours,
  when,
} from "../web/src/team-view.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the Team view exists only where the owner turned Team on", () => {
  assert.equal(teamShown(undefined), false, "a project with no settings is off");
  assert.deepEqual(
    TEAM_MODES.map((team) => [team, teamShown({ team })]),
    [
      ["off", false],
      ["ask", true],
      ["auto", true],
    ],
  );
  // An engine from before Team answers settings without it, and a later one may answer a mode this page doesn't know.
  // Neither says that the owner turned Team on.
  for (const team of [undefined, null, "", "on", "later-mode", true])
    assert.equal(teamShown({ team } as unknown as ProjectWorkSettings), false, `team: ${String(team)}`);
  assert.equal(teamShown({} as ProjectWorkSettings), false);
});

test("a room is drawn only for a project with Team on, and Team itself can always be opened", () => {
  const workbench = read("web/src/Workbench.tsx");
  // The workbench hosts the room once, as the app's Team view. It lists every project, each with whether Team is on
  // by the page's one check (teamProjects in web/src/team-setup.ts), so a project with Team off can be found and set up.
  assert.equal(workbench.match(/<TeamRoom\b/g)?.length, 1);
  assert.doesNotMatch(workbench, /<TeamPage\b/);
  assert.match(workbench, /<TeamRoom\s+\/\/[^\n]*\n\s+projects=\{teamProjects\(projects, board\)\}/);
  assert.match(read("web/src/team-setup.ts"), /on: teamShown\(board\.projects\.find\(\(b\) => b\.project === p\.id\)\)/);
  // The room draws a page only for a project that has Team on. Any other gets its setup, and no project gets a way to add one.
  const room = read("web/src/TeamRoom.tsx");
  assert.equal(room.match(/<TeamPage\b/g)?.length, 1);
  assert.equal(room.match(/<TeamSetup\b/g)?.length, 1);
  assert.ok(room.indexOf("if (!project?.on)") > 0 && room.indexOf("if (!project?.on)") < room.indexOf("<TeamPage"), "Team off, no page");
  assert.ok(room.indexOf("if (!project?.on)") < room.indexOf("<TeamSetup") && room.indexOf("<TeamSetup") < room.indexOf("<TeamPage"));
  // The setup draws nothing of the room and reads none of Team's answers: only the board the workbench already holds.
  const setup = read("web/src/TeamSetup.tsx") + read("web/src/team-setup.ts");
  assert.doesNotMatch(setup, /TeamPage|loadTeam|team-source|team-room|team-window|teamRuns|readRoom|localStorage/);
  // The project's page leads there only where that project's own setting is on.
  const shortcut = workbench.slice(workbench.indexOf("function openTeam()"), workbench.indexOf("function renderPlan()"));
  assert.match(
    shortcut,
    /onTeam\s*&&\s*teamShown\(board\.projects\.find\(\(p\) => p\.project === project\.id\)\)\s*&&/,
    "only where the project's own setting allows it",
  );
  assert.match(shortcut, /rememberTeamProject\(project\.id\);\s*onTeam\(\);/);
  assert.match(workbench, /<h1>\{project\.name\}<\/h1>[\s\S]*?\{openTeam\(\)\}\s*<p>Workstreams<\/p>/);
  assert.equal(workbench.match(/Open Team/g)?.length, 1);
  // The app's navigation offers Team from the first launch, whatever any project's setting, between the task
  // workspace and the statistics, and the app reads nothing to do so.
  const app = read("web/src/App.tsx");
  assert.match(app, /onOpenTeam=\{\(\) => openView\("team"\)\}/);
  assert.doesNotMatch(app, /teamAnywhere|onTeamProjects/);
  assert.doesNotMatch(workbench, /teamAnywhere|onTeamProjects/);
  assert.doesNotMatch(app, /api\s*\.\s*workspace\(/);
  const bar = read("web/src/TopBar.tsx");
  assert.match(bar, /\{onOpenTeam && \(\s*<button type="button" className=\{`icon-button\$\{teamOpen \? " on" : ""\}`\} aria-label="Team"/);
  const at = (label: string) => bar.indexOf(`aria-label="${label}"`);
  assert.ok(
    at("Task workspace") > 0 && at("Task workspace") < at("Team") && at("Team") < at("Statistics"),
    "Team stands between the workspace and the statistics",
  );
  // A visit never starts on it: only an address that names the Team view opens it, and the workbench's own addresses never do.
  assert.match(app, /url\.searchParams\.get\("view"\) === "team" && !url\.searchParams\.get\("session"\) \? "team" : viewAt\(url\)/);
  assert.doesNotMatch(read("web/src/workspace.ts"), /"team"/);
});

test("sample data shows only behind the switch, and is loaded only then", async () => {
  assert.equal(sampleState(""), null);
  assert.equal(sampleState("?session=claude%3As"), null);
  assert.equal(sampleState("?team-sample=paused"), "paused");
  for (const state of SAMPLE_STATES) assert.ok(isSampleState(state));
  assert.equal(isSampleState("made-up"), false);
  assert.equal(isSampleState(null), false);
  // The page and the workbench never import the samples: only the source does, lazily, when the switch is there.
  for (const file of ["TeamPage.tsx", "TeamPlan.tsx", "TeamParts.tsx", "Workbench.tsx", "team-view.ts", "team-compose.ts", "api.ts"].map((f) => `web/src/${f}`))
    assert.doesNotMatch(read(file), /team-sample/, `${file} names the sample data`);
  const source = read("web/src/team-source.ts");
  assert.doesNotMatch(source, /^import .*team-sample/m, "the source imports the samples up front");
  assert.match(source, /await import\("\.\/team-sample\.ts"\)/);
  const shown = await loadTeam("C:\\synthetic\\alpha", undefined, "?team-sample=limit");
  // It is a state of its own, never "ready", and it says nothing of the project it was asked for.
  assert.ok(shown.state === "sample" && shown.sample === "limit" && !JSON.stringify(shown.data).includes("synthetic"));
  // An unknown state name shows the ordinary run, never an error and never real data.
  const other = await loadTeam("C:\\synthetic\\alpha", undefined, "?team-sample=nonsense");
  assert.ok(other.state === "sample" && other.sample === "run");
  // Nothing is sent from a sample page.
  assert.deepEqual(await act({ to: "runs", change: { action: "pause-all" } }, "?team-sample=run"), { ok: false, message: SAMPLE_ONLY });
});

test("every sample is a whole page of data in the contract's shape", () => {
  for (const state of SAMPLE_STATES) {
    const data = teamSample(state);
    const sessions = new Set(data.sessions.map((s) => s.session));
    const streams = new Set(data.workstreams.map((w) => w.id));
    const tasks = new Set(data.tasks.map((t) => t.id));
    for (const c of data.candidates ?? []) assert.ok(sessions.has(c), `${state}: candidate ${c}`);
    if (data.leader) assert.ok(sessions.has(data.leader.session), `${state}: the leader's session`);
    for (const t of data.tasks) {
      assert.ok(t.workstream === null || streams.has(t.workstream), `${state}: ${t.id}'s workstream`);
      for (const s of [t.holder, t.agent, t.reviewer]) assert.ok(s === null || sessions.has(s), `${state}: ${t.id}'s session ${s}`);
      for (const r of t.needsOwner) assert.ok(NEEDS_OWNER_REASONS.includes(r));
    }
    for (const w of data.wakes ?? []) {
      assert.ok(sessions.has(w.recipient), `${state}: wake ${w.id}'s recipient`);
      for (const c of w.causes) assert.ok(c.task === null || tasks.has(c.task), `${state}: wake ${w.id}'s task`);
    }
    // Every line that names a session names one the sample has: none is let through for naming nothing.
    for (const e of data.conversation) if ("session" in e) assert.ok(e.session && sessions.has(e.session), `${state}: entry ${e.id}'s session`);
    // Two calls never share an object: a page can't change another page's sample.
    assert.notEqual(teamSample(state).tasks, data.tasks);
  }
});

test("each state the page must show is told apart, with what the owner is told at the top", () => {
  const titles = (state: (typeof SAMPLE_STATES)[number]) => notices(teamSample(state)).map((n) => n.title);
  assert.deepEqual(
    SAMPLE_STATES.map((s) => [s, pageState(teamSample(s))]),
    [
      ["run", "running"],
      ["no-run", "no-run"],
      ["no-leader", "running"],
      ["leader-closed", "running"],
      ["reappoint", "running"],
      ["subscription-only", "running"],
      ["paused", "paused"],
      ["paused-all", "paused-all"],
      ["limit", "limit"],
      ["nothing", "nothing"],
      // What one that goes on waits for is told apart too (test/team-standing.test.ts).
      ["waits-agent", "running"],
      ["waits-ci", "running"],
      ["waits-memory", "running"],
      ["recovering", "running"],
      ["turn-stuck", "running"],
      ["circle", "running"],
      ["ended", "ended"],
      ["stopped", "ended"],
      ["same-names", "running"],
    ],
  );
  assert.deepEqual(titles("run"), [], "a run that is fine says nothing at the top");
  assert.deepEqual(titles("paused"), ["This run is paused"]);
  assert.deepEqual(titles("paused-all"), ["Everything is paused"]);
  assert.deepEqual(titles("limit"), ["The turn limit is reached"]);
  assert.deepEqual(titles("nothing"), ["Nothing to do right now"]);
  assert.deepEqual(titles("ended"), ["This run has ended"]);
  assert.deepEqual(titles("subscription-only"), ["Billing holds some agents"]);
  // With no run open there is nothing to hold: the form that starts one says it.
  assert.deepEqual(notices({ ...teamSample("no-run"), billingHeld: teamSample("subscription-only").billingHeld }), []);
  assert.match(notices(teamSample("subscription-only"))[0].text, /deliveries to Codex now, so wake-ups to it wait/);
  // Pause all outranks the run's own pause and the limit: it holds every project.
  const both = { ...teamSample("limit"), pausedAll: true };
  assert.equal(pageState(both), "paused-all");
  assert.deepEqual(runMeter(teamSample("limit")), { used: 30, limit: 30, reached: true, text: "30 of 30" });
  assert.equal(runMeter(teamSample("ended"))?.reached, false, "an ended run is not waiting at its limit");
  assert.equal(runMeter(teamSample("no-run")), null);
});

test("the leader's line says who leads, how it assigns, and what to do when it can't", () => {
  const state = (s: (typeof SAMPLE_STATES)[number]) => leaderState(teamSample(s));
  assert.deepEqual([state("run").state, state("run").label, state("run").note], ["ready", "Ready", null]);
  assert.equal(state("no-leader").state, "none");
  assert.match(state("no-leader").note ?? "", /This run lost its leader/);
  assert.match(leaderState({ ...teamSample("no-leader"), run: null }).note ?? "", /Choose a session to lead/);
  assert.match(leaderState({ ...teamSample("no-leader"), candidates: [] }).note ?? "", /No session of this project is listed/);
  assert.match(leaderState({ ...teamSample("no-leader"), candidates: null }).note ?? "", /couldn't be read/);
  assert.equal(state("leader-closed").state, "closed");
  assert.match(state("leader-closed").note ?? "", /doesn't open a closed session/);
  // A leader appointed before Team keeps the actions it was given, so the page asks the owner to appoint it again.
  assert.equal(state("reappoint").state, "reappoint");
  assert.match(state("reappoint").note ?? "", /doesn't let it see its team's work and propose a plan\. Appoint it again as Team leader/);
  // Whether it assigns directly is the engine's own word on its offer action, and unknown stays unknown.
  assert.equal(leaderMode({ offers: true }), "Assigns directly");
  assert.equal(leaderMode({ offers: false }), "Proposes for approval");
  assert.match(leaderMode({ offers: null }), /isn't known/);
  const data = teamSample("run");
  // A session its agent doesn't list is not called closed: the page doesn't know that.
  const gone = { ...data, sessions: data.sessions.map((s) => ({ ...s, open: null })) };
  assert.equal(leaderState(gone).label, "Leader not listed");
  assert.equal(sessionName(data, "codex:sample-auth"), "Codex · Auth");
  assert.equal(sessionName(data, "grok:unknown"), "grok:unknown");
  // A browser is told of a session only the desktop app shows by a stand-in with a number: it is named as that, and
  // two of them stay two.
  assert.equal(sessionName(data, "grok:~desktop-only-1"), "A session only the desktop app shows · 1");
  assert.equal(sessionName(data, "grok:~desktop-only-2"), "A session only the desktop app shows · 2");
});

test("Needs you lists plans, permissions, blockers, changed tasks, disagreements, confirmations and uncertain wake-ups", () => {
  const data = teamSample("run");
  assert.deepEqual(
    needs(data, null).map((n) => n.id),
    [
      "plan:plan-2",
      "permission:permission-camera",
      "blocker:t-upload",
      "changed:t-progress",
      "confirm:t-sessions",
      "disagreement:t-retry",
      "wake:wake-uncertain",
    ],
  );
  // One workstream: only what belongs to it.
  assert.deepEqual(
    needs(data, "ws-mobile").map((n) => n.id),
    ["permission:permission-camera", "blocker:t-upload", "changed:t-progress", "disagreement:t-retry"],
  );
  assert.deepEqual(needs(data, "ws-docs"), []);
  // An approved, declined or superseded plan needs nothing, and only the newest proposed one can be decided.
  assert.ok(!needs(data, null).some((n) => n.kind === "plan" && n.plan === "plan-1"));
  assert.ok(!needs({ ...data, card: null }, null).some((n) => n.kind === "plan"));
  // A task marked for the owner needs them only once its work is proposed.
  const early = structuredClone(data);
  for (const t of early.tasks) if (t.id === "t-sessions") t.proposal = null;
  assert.ok(!needs(early, null).some((n) => n.id === "confirm:t-sessions"));
  // Where no rule completes tasks, every proposal the owner could confirm now is theirs, marked or not.
  const plain = structuredClone(data);
  for (const t of plain.tasks) if (t.id === "t-sessions") t.needsOwner = [];
  assert.ok(!needs(plain, null).some((n) => n.id === "confirm:t-sessions"));
  assert.ok(needs({ ...plain, taskStates: null }, null).some((n) => n.id === "confirm:t-sessions"));
  // Claims and offers that wait, an offer that couldn't be made, and a change recorded after completion.
  const more = structuredClone(data);
  for (const t of more.tasks) {
    if (t.id === "t-stay") Object.assign(t, { asks: 2, needsOwner: ["unassignable"] });
    if (t.id === "t-guide") t.needsOwner = ["late-change"];
  }
  const kinds = needs(more, null).map((n) => n.id);
  for (const id of ["asks:t-stay", "unassignable:t-stay", "late:t-guide"]) assert.ok(kinds.includes(id), id);
  // A task the owner moved out of the project asks for nothing here.
  for (const t of more.tasks) t.moved = true;
  assert.deepEqual(
    needs(more, null).map((n) => n.kind),
    ["plan", "permission", "wake"],
  );
  // A waiting wake-up is not a decision: it shows under the run's status with why it waits.
  assert.deepEqual(
    wakeRows(data).map((w) => [w.id, w.label, w.value, w.note]),
    [["wake-held", "Claude Code · Docs and reviews", "An earlier wake-up to this session hasn't settled", "A wake-up about work ready for review."]],
  );
  const wake = data.wakes![0];
  assert.equal(wakeFor(wake), "about work ready for review");
  assert.equal(wakeFor({ ...wake, causes: [] }), "with no cause left");
  // An ended run asks for nothing about its plan or its changed tasks.
  const ended = { ...structuredClone(data), run: { ...data.run!, state: "ended" as const, reason: "stopped" as const } };
  assert.ok(!needs(ended, null).some((n) => n.kind === "plan" || n.kind === "changed"));
  // Every reason and every hold has its sentence.
  for (const r of NEEDS_OWNER_REASONS) assert.ok(NEEDS_OWNER[r].length > 10);
  for (const h of WAKE_HOLDS) assert.ok(WAKE_HOLD[h].length > 3);
});

test("a held task is under Needs you only once it is the owner's step, and an item says which session it is about", () => {
  const data = teamSample("run");
  const task = data.tasks.find((t) => t.id === "t-stay")!;
  const held = (more: Partial<TeamTaskView>): TeamPageData => ({
    ...data,
    taskStates: {
      ...data.taskStates,
      [task.id]: { ...data.taskStates![task.id], status: "open", listed: { id: "held:1", reason: "no-progress", at: 1, last: null }, ...more },
    },
  });
  const listed = (d: TeamPageData) => needs(d, null).some((n) => n.id === "stopped:t-stay");
  const hold = (at: NonNullable<TeamTaskView["hold"]>["with"]) => held({ hold: { at: 1, rounds: 2, with: at } });
  assert.deepEqual([hold("with-leader"), hold("with-arbiter"), hold("with-owner")].map(listed), [false, false, true]);
  assert.deepEqual(
    [hold("with-leader"), hold("with-arbiter"), hold("with-owner")].map((d) => askedFirst(d, task)),
    ["with-leader", "with-arbiter", null],
  );
  // One the engine doesn't say it of is the owner's, as it was.
  assert.equal(listed(held({})), true);
  assert.match(stoppedAs(hold("with-arbiter"), task)!.says, /An arbiter is asked/);
  const arbitration: NonNullable<TeamTaskView["arbitration"]> = {
    id: "a1",
    arbiter: "codex:sample-auth",
    askedBy: "claude:lead",
    askedAt: 1,
    lapsesAt: 2,
    state: "ended",
    current: true,
    endedAt: 2,
    ended: "lapsed",
    upheld: 0,
    dismissed: 0,
    summary: null,
  };
  assert.equal(arbitrationAs(held({ arbitration }), task), "An arbitration ended. Codex · Auth didn't rule in time.");
  assert.match(
    arbitrationAs(held({ arbitration: { ...arbitration, state: "ruled", ended: null, upheld: 1 } }), task)!,
    /1 upheld, 0 dismissed\. A ruling approves nothing\./,
  );
  assert.equal(arbitrationAs(data, task), null);
  const open = { arbitration: { ...arbitration, state: "open" as const, endedAt: null, ended: null } };
  assert.match(arbitrationAs(held({ ...open, hold: { at: 1, rounds: 2, with: "with-arbiter" } }), task)!, /asked Codex · Auth to rule on it/);
  assert.match(arbitrationAs(held({ ...open, hold: { at: 1, rounds: 2, with: "with-owner" } }), task)!, /was asked to rule on it, and can't/);
  // The strip shows an item beside the leader's name: it carries the session the item is about.
  const blocked = needs(data, null).find((n) => n.id === "blocker:t-upload")!;
  assert.equal(needSession(data, blocked), data.tasks.find((t) => t.id === "t-upload")!.holder);
});

test("a task that changed after approval says so before anything else about it", () => {
  const data = teamSample("run");
  const task = (id: string) => data.tasks.find((t) => t.id === id)!;
  assert.equal(changedAfterApproval(task("t-progress")), true);
  assert.equal(changedAfterApproval(task("t-reset")), false);
  // The edit stops only what the engine does by itself: who does and reviews the task stays. Never that no rule applies.
  assert.equal(
    changedText(data, task("t-progress")),
    "You approved revision 1, and the task is now at revision 2. Its worker and reviewer stay as named, but Agent Connector does nothing for it by itself until you approve it as it now stands.",
  );
  assert.equal(changedText(teamSample("ended"), task("t-progress")), "You approved revision 1, and the task is now at revision 2.");
  for (const file of ["TeamPage.tsx", "TeamPlan.tsx", "team-view.ts"]) assert.doesNotMatch(read(`web/src/${file}`), /rules don't apply/i, file);
  assert.deepEqual(
    data.tasks.map((t) => [t.id, taskState(data, t).label]),
    [
      ["t-reset", "In review"],
      ["t-stay", "Waiting on another task"],
      ["t-sessions", "Yours to confirm"],
      ["t-upload", "Blocked"],
      ["t-progress", "Changed after approval"],
      ["t-retry", "Sent back twice"],
      ["t-guide", "Done, after its review"],
    ],
  );
  // A done task is done, whatever it was marked with.
  assert.equal(taskState(data, { ...task("t-retry"), column: "done" }).label, "Done");
  const proposal = { id: "p", verdict: "changes-requested" as const, confirmable: false };
  assert.equal(taskState(data, { ...task("t-reset"), proposal }).label, "Changes requested");
  assert.equal(taskState(data, { ...task("t-reset"), moved: true, revision: 9 }).label, "Not in this project now");
  // What the run's rules did with a ready task is said only where the engine reports it.
  const ready = { ...task("t-stay"), column: "ready" as const };
  const told = (more: Partial<TeamTaskView>) => ({ ...data, taskStates: { "t-stay": { ...data.taskStates!["t-stay"], ...more } } });
  const listed = (reason: string, last: string | null = null) => told({ phase: "owner", queued: false, listed: { id: "held:1", reason, at: 1, last } });
  assert.deepEqual(
    [
      told({ queued: true }),
      told({ queued: false, phase: "offered" }),
      listed("stalled"),
      listed("offer-expired"),
      listed("claim-lapsed"),
      // An ending or a reason without words of its own still says what it is, and never shows a code.
      listed("offer-withdrawn"),
      listed("claim-superseded"),
      listed("a-later-reason"),
      { ...data, taskStates: null },
    ].map((d) => taskState(d, ready).label),
    ["Waits for its session", "Offered", "Nobody is acting on it", "Offer expired", "Claim lapsed", "Offer ended", "Claim ended", "Waits for you", "Ready"],
  );
  for (const reason of ["offer-withdrawn", "claim-superseded", "a-later-reason"])
    assert.doesNotMatch(stoppedAs(listed(reason), ready)!.says, /[a-z]-[a-z]+ed\b/);
  // Who does a task can be named until it is finished, gone, or its run has ended.
  assert.deepEqual([canReassign(data, ready), canReassign(data, task("t-guide")), canReassign(teamSample("ended"), ready)], [true, false, false]);
});

test("a reviewer that can't take the work is the engine's to name: each reason says what settles it, and shows no code", () => {
  const data = teamSample("run");
  const task = { ...data.tasks.find((t) => t.id === "t-reset")!, proposal: { id: "p", verdict: null, confirmable: true }, needsOwner: [] };
  for (const [last, says] of [
    ["access-revoked", /access to Agent Connector is revoked.*Restore its access/],
    ["needs-role", /hasn't the role to review.*Give it that role/],
    ["not-separate", /held this task, or isn't separate enough.*Name another reviewer/],
    ["separation-unknown", /can't be told now/],
    ["scope-unavailable", /can't be verified now.*Make the project's folder and workstream available again/],
    ["a-later-reason", /can't take this review now\. Name another reviewer/],
  ] as const) {
    const work = { ...data.taskStates!["t-reset"], needsOwner: [], listed: { id: null, reason: "reviewer-cannot-review", at: 1, last } };
    const told = { ...data, taskStates: { "t-reset": work } };
    const [why, ...more] = whyYours(told, task);
    assert.deepEqual([more, taskState(told, task).label], [[], "Yours to confirm"], last);
    assert.match(why, says);
    assert.ok(!why.includes(last), why);
  }
});

test("workstreams show progress and how many items need the owner", () => {
  const rows = streamRows(teamSample("run"));
  assert.deepEqual(
    rows.map((r) => [r.id, r.name, r.note, r.needs]),
    [
      [null, "All workstreams", "1 of 7 done, 1 blocked, 3 in review, 1 changed after approval", 7],
      ["ws-login", "Login fixes", "0 of 3 done, 2 in review", 3],
      ["ws-mobile", "Mobile app", "0 of 3 done, 1 blocked, 1 in review, 1 changed after approval", 4],
      ["ws-docs", "Docs cleanup", "1 of 1 done", 0],
    ],
  );
  // A workstream the run doesn't touch, hidden from agents or not, isn't a filter row.
  assert.ok(!rows.some((r) => r.id === "ws-private"));
  assert.deepEqual(
    streamRows(teamSample("no-run")).map((r) => r.note),
    ["No tasks yet"],
  );
});

test("a criterion shows the worker's claim and the reviewer's, in words", () => {
  assert.deepEqual(criterionClaims({ text: "x", worker: "met", reviewer: "approved" }), { worker: "says met", reviewer: "approved the work", tone: "success" });
  assert.deepEqual(criterionClaims({ text: "x", worker: "met", reviewer: "not-met" }), { worker: "says met", reviewer: "not met", tone: "warning" });
  assert.deepEqual(criterionClaims({ text: "x", worker: null, reviewer: null }), { worker: "nothing reported", reviewer: "no verdict yet", tone: "neutral" });
  assert.equal(criterionClaims({ text: "x", worker: "not-applicable", reviewer: null }).worker, "says not applicable");
});

test("an update shows its report summary, or the first lines of the reply, and never a rewritten one", () => {
  const entry = { kind: "update" as const, id: "u", at: 1, session: "s", did: "progress" as const, task: null, workstream: null };
  const update = (summary: string | null, original: string | null, report: UpdateReport | null = null) => updateText({ ...entry, summary, original, report });
  const [more, report] = ["Full note", null];
  assert.deepEqual(update("Fixed. Ready for review.", "The long reply."), { summary: "Fixed. Ready for review.", original: "The long reply.", report, more });
  // No summary: the reply's own first two lines, joined, and the whole reply on request.
  assert.deepEqual(update(null, "Line one.\n\n  Line two.  \nLine three."), {
    summary: "Line one. Line two.",
    original: "Line one.\n\n  Line two.  \nLine three.",
    report,
    more,
  });
  // Nothing more to open when the original says the same.
  assert.deepEqual(update(null, "One line."), { summary: "One line.", original: null, report, more });
  assert.deepEqual(update(null, null), { summary: "It wrote nothing with it.", original: null, report, more });
  // A report is there to open when it says more than the summary that is shown already.
  const task = { revision: 1, acceptance: ["It works."] };
  const progress = { schema: "report/1" as const, revision: 1, summary: "Halfway." };
  assert.deepEqual(update("Halfway.", null, { task, progress }), { summary: "Halfway.", original: null, report, more });
  const next = { task, progress: { ...progress, next: "Write the tests." } };
  assert.deepEqual(update("Halfway.", null, next), { summary: "Halfway.", original: null, report: next, more: "Full report" });
  const long = firstLines(`${"word ".repeat(100)}end`);
  assert.ok(long.length <= 241 && long.endsWith("…") && !long.includes("  "), "a long first line is cut at a word");
  assert.equal(firstLines("x".repeat(500)).length, 241);
});

test("one conversation: updates gathered, a filter over the same lines, and the leader change marked", () => {
  const data = teamSample("run");
  const shape = (filter: string | null) =>
    conversation(data, filter).map((b) => (b.kind === "updates" ? `updates:${b.entries.map((e) => e.id).join("+")}` : `${b.entry.kind}:${b.entry.id}`));
  assert.deepEqual(shape(null), ["owner:c1", "run:c2", "leader-changed:c3", "leader-said:c4", "run:c5", "updates:c6+c7+c8", "leader-said:c9"]);
  assert.deepEqual(shape("ws-mobile"), ["updates:c7"]);
  assert.deepEqual(shape("ws-login"), ["updates:c6"]);
  // Its parts are shown together oldest first, and updates apart in time by another line stay apart.
  const sent = (id: string, at: number): TeamEntry => ({
    kind: "update",
    id,
    at,
    session: "s",
    did: "progress",
    task: null,
    workstream: null,
    summary: id,
    original: null,
    report: null,
  });
  const said = (id: string, at: number): TeamEntry => ({ kind: "to-leader", id, at, text: "go on" });
  const drawn = (...parts: TeamEntry[][]) => {
    const page: TeamPageData = { ...data, conversation: oneConversation(...parts) };
    return conversation(page, null).map((b) => (b.kind === "updates" ? b.entries.map((e) => e.id).join("+") : b.entry.id));
  };
  assert.deepEqual(drawn([sent("a", 10), sent("b", 30)], [said("o", 20)]), ["a", "o", "b"]);
  assert.deepEqual(drawn([sent("a", 10)], [], [said("o", 20)], [sent("b", 15)]), ["a+b", "o"]);
  // With the clock set back meanwhile, each part keeps its own order, and nothing comes before the run's first line.
  assert.deepEqual(drawn([sent("a", 10), sent("b", 30), sent("c", 25), sent("d", 31)], [said("o", 20), said("p", 8)]), ["a", "o", "p", "b+c+d"]);
  assert.deepEqual(drawn([sent("a", 10)], [said("o", 5)]), ["a", "o"]);
  assert.deepEqual(
    troubledTurns(data).turns.map((t) => [t.id, t.ended]),
    [[41, "interrupted"]],
    "an open turn is not a troubled one",
  );
});

test("a plan's card says whom it names, what is known of them, and only what approving does in this engine", () => {
  const data = teamSample("run");
  const plan = data.card!.plan;
  assert.equal(planBy(data, plan), "Proposed by Claude Code · Lead the login work");
  assert.equal(planBy(data, { author: "owner" }), "Edited by you");
  assert.equal(planTarget(data, plan.proposal.workstream), "In Login fixes");
  assert.equal(planTarget(data, { create: { name: "Billing", purpose: "" } }), "In a new workstream, “Billing”");
  const base: PlanSessionFacts = {
    session: "codex:a",
    does: ["x"],
    reviews: [],
    listed: "yes",
    inProject: true,
    accessRevoked: false,
    trust: "routing",
    trustAt: 1_000,
    trustFrom: "record",
    trustNote: null,
    reviewRole: "none",
    reviewerDesignated: false,
    verdictWouldCount: false,
    cannotActYet: [],
    cannotTell: [],
  };
  assert.deepEqual(sessionFacts(base), ["Listed by its agent", "In this project", `Identity by session id only, last seen ${when(1_000)}`]);
  // A connection it holds is what its next call goes by. A call on record is over.
  assert.equal(sessionFacts({ ...base, trust: "corroborated", trustFrom: "connection" })[2], "Corroborated identity, by the connection it holds now");
  // Reviewing is spoken of only for a session the plan names to review.
  // Its role to review is one of four, by the check a review makes: holding a role isn't being able to use it.
  const role = (reviewRole: PlanSessionFacts["reviewRole"]) =>
    sessionFacts({ ...base, reviews: ["y"], trust: "corroborated", reviewRole, reviewerDesignated: reviewRole === "usable", verdictWouldCount: true }).slice(3);
  assert.deepEqual(
    (["usable", "not-usable", "unknown", "none"] as const).map((r) => role(r)[0]),
    [
      "May review here",
      "Has the role to review here, but can't use it now",
      "Has the role to review here, and whether it can use it now isn't known",
      "Hasn't the role to review here",
    ],
  );
  assert.equal(role("usable")[1], "Its verdict would count");
  // What isn't known is said to be unknown, never left out.
  assert.deepEqual(
    sessionFacts({ ...base, listed: "unknown", inProject: null, trust: null, trustAt: null, accessRevoked: true, reviews: ["y"], verdictWouldCount: null }),
    [
      "Whether its agent lists it isn't known",
      "Its project isn't known",
      "No call from it on record in the last 90 days",
      "Access revoked",
      "Hasn't the role to review here",
      "Whether its verdict would count isn't known",
    ],
  );
  assert.doesNotMatch(approvalText(data), /This version offers no task/);
  assert.match(approvalText({ ...data, taskStates: null }), /This version offers no task by itself: you assign each one in Plan/);
});

test("what this engine doesn't report is named once, and nothing stands in for it", () => {
  const data = teamSample("run");
  assert.deepEqual(absentParts(data), []);
  const real = { ...data, wakes: null, taskStates: null, turns: null, unfinished: null, billingHeld: null };
  assert.equal(absentParts(real).length, 4);
  assert.match(absentParts(real)[0], /Wake-ups\. Agent Connector starts no session's turn by itself/);
  assert.doesNotMatch(absentParts(real).join(" "), /counts no turns/, "agents' messages are counted whether or not anything is woken");
  assert.deepEqual([wakeRows(real), troubledTurns(real)], [[], { turns: [], more: 0 }]);
  assert.ok(!needs(real, null).some((n) => n.kind === "wake"));
  // Without a wake-up, the owner is told to ask for the plan; with them, that the engine does.
  const waiting = { ...real, needsPlan: true, card: null };
  assert.match(notices(waiting).find((n) => n.id === "needs-plan")?.text ?? "", /doesn't ask the leader by itself/);
  assert.match(notices({ ...waiting, wakes: [] }).find((n) => n.id === "needs-plan")?.text ?? "", /The leader is asked/);
});

test("choosing a leader sends what makes that session lead, and nothing when it does or can't", () => {
  const data = teamSample("run");
  const [LEAD, AUTH] = ["claude:sample-lead", "codex:sample-auth"];
  const role = data.roles.lead!.id;
  assert.equal(leaderChange(data, LEAD), null);
  // One decision that names the run, whether it has a leader or lost it: the engine makes both changes, or neither.
  assert.deepEqual(leaderChange(data, AUTH), {
    label: "Make leader",
    action: { to: "designate", project: data.project, session: AUTH, role, run: "run-sample" },
  });
  const lost = teamSample("no-leader");
  assert.deepEqual(leaderChange(lost, AUTH), {
    label: "Make leader",
    action: { to: "designate", project: lost.project, session: AUTH, role, run: "run-sample" },
  });
  // A session that may lead already is given the run it doesn't lead.
  const able = { designation: "d-auth", session: AUTH, scope: null, lacks: [], leads: true, offers: true };
  assert.deepEqual(leaderChange({ ...lost, leaders: [able] }, AUTH), {
    label: "Let it lead this run",
    action: { to: "runs", change: { action: "set-leader", run: "run-sample", leader: "d-auth" } },
  });
  const idle = { ...lost, run: null, runScope: null };
  assert.equal(leaderChange({ ...idle, leaders: [able] }, AUTH), null, "with no run it is the project's leader already");
  assert.deepEqual(leaderChange(idle, AUTH)?.label && (leaderChange(idle, AUTH) as { action: unknown }).action, {
    to: "designate",
    project: lost.project,
    session: AUTH,
    role,
    run: null,
  });
  assert.equal(leaderChange(teamSample("reappoint"), LEAD)?.label, "Appoint again as Team leader");
  // A run led for one workstream takes only a leader of that workstream, and the page can't designate one there.
  // The engine says which part the run is led for, so this holds just as well once its leader is gone.
  const scoped = { ...data, runScope: { workstream: "ws-login" }, leader: { ...data.leader!, scope: "ws-login" } };
  for (const one of [scoped, { ...scoped, leader: null, leaders: [] }, { ...scoped, leader: null, leaders: [able] }]) {
    const refused = leaderChange(one, AUTH);
    assert.ok(refused && refused.label === null && /led for Login fixes only/.test(refused.why));
    assert.deepEqual(leaderChange({ ...one, leaders: [able, { ...able, designation: "d-lane", scope: "ws-login" }] }, AUTH), {
      label: "Let it lead this run",
      action: { to: "runs", change: { action: "set-leader", run: "run-sample", leader: "d-lane" } },
    });
  }
  // And a leader of one workstream is no leader of a run of the whole project: it is appointed for that.
  assert.equal(leaderChange({ ...lost, leaders: [{ ...able, scope: "ws-login" }] }, AUTH)?.label, "Make leader");
  // Where the engine doesn't say, nothing is guessed and nobody is appointed.
  for (const one of [data, lost]) {
    const unknown = leaderChange({ ...one, runScope: null }, AUTH);
    assert.ok(unknown && unknown.label === null && /doesn't say which part of the project/.test(unknown.why));
  }
  assert.equal(leaderChange({ ...lost, roles: { lead: null, review: null } }, AUTH)?.label, null);
  // A run starts only with a leader that may lead, in a project whose agents are on.
  assert.equal(startLeaders(data).why, null);
  assert.match(startLeaders({ ...data, mode: "off" }).why ?? "", /Agent claims are Off/);
  assert.match(startLeaders(teamSample("reappoint")).why ?? "", /A run needs a leader/);
});

test("two sessions that read the same are told apart by the start of their ids, and no other is", () => {
  const data = teamSample("run");
  const [LEAD, AUTH] = ["claude:sample-lead", "codex:sample-auth"];
  assert.equal(sessionName(data, AUTH), "Codex · Auth");
  const twin = (id: string, title: string | null) => ({ ...data.sessions.find((s) => s.session === AUTH)!, session: `codex:${id}`, title });
  const two = { ...data, sessions: [...data.sessions, twin("0a1b2c3d-1111-aaaa", null), twin("0a1b2c3d-2222-bbbb", null), twin("9f8e7d6c-3333", "Auth")] };
  assert.equal(sessionName(two, "codex:0a1b2c3d-1111-aaaa"), "Codex · 0a1b2c3d-1…");
  assert.equal(sessionName(two, "codex:0a1b2c3d-2222-bbbb"), "Codex · 0a1b2c3d-2…");
  assert.notEqual(sessionName(two, "codex:9f8e7d6c-3333"), sessionName(two, AUTH));
  assert.match(sessionName(two, "codex:9f8e7d6c-3333"), /^Codex · Auth · 9f8e7d6c/);
  assert.equal(sessionName(two, LEAD), "Claude Code · Lead the login work", "one that reads like no other stays as it was");
});

test("what is saved of a workstream is what the owner changed, and nothing else", () => {
  const stream = { id: "ws-login", name: "Login fixes", purpose: "Sign-in", archived: false, hiddenFromAgents: false };
  const change = (more: object) => ({ action: "describe-workstream", workstream: "ws-login", ...more });
  assert.equal(describeChange(stream, {}), null);
  assert.deepEqual(describeChange(stream, { purpose: "Sign-in and reset " }), change({ purpose: "Sign-in and reset" }));
  assert.deepEqual(describeChange(stream, { hidden: true }), change({ hideFromAgents: true }));
  assert.deepEqual(describeChange(stream, { purpose: "", hidden: true }), change({ purpose: "", hideFromAgents: true }));
  assert.equal(describeChange(stream, { purpose: " Sign-in ", hidden: false }), null, "typed back to what it was");
  // Another window hid it while the purpose was being written: the purpose is saved, and it stays hidden.
  assert.deepEqual(describeChange({ ...stream, hiddenFromAgents: true }, { purpose: "Sign-in and reset" }), change({ purpose: "Sign-in and reset" }));
  assert.equal(describeChange({ ...stream, hiddenFromAgents: true }, { hidden: true }), null, "it is as the owner wants it already");
});

test("the run's status says what counts as a turn, also where nothing is woken yet", () => {
  const data = teamSample("run");
  for (const one of [data, { ...data, wakes: null }]) {
    assert.match(turnsCounted(one), /Each message an agent sends to a session in this project/);
    assert.match(turnsCounted(one), /Yours aren't counted/);
    assert.match(turnsCounted(one), /At 30,/);
    assert.doesNotMatch(turnsCounted(one), /none are counted/);
  }
  assert.match(turnsCounted(data), /each wake-up/);
  assert.doesNotMatch(turnsCounted({ ...data, wakes: null }), /each wake-up/);
  assert.equal(turnsCounted(teamSample("ended")), "The run has ended.");
});

test("the room's columns stand beside the conversation where they fit, in the order they are written, and the conversation always stays", () => {
  // Narrow: the conversation alone. The two other columns open over it, from the header.
  assert.deepEqual(pageParts(390), ["main"]);
  assert.deepEqual(pageParts(ROOM_WIDTHS.rail - 1), ["main"]);
  // Then who is in the team beside it, then the overview as well.
  assert.deepEqual(pageParts(ROOM_WIDTHS.rail), ["streams", "main"]);
  assert.deepEqual(pageParts(ROOM_WIDTHS.side - 1), ["streams", "main"]);
  for (const width of [ROOM_WIDTHS.side, 1440, 1920]) assert.deepEqual(pageParts(width), ["streams", "main", "side"]);
  // The stylesheet moves nothing out of the order it is written in. It has no widths of its own for the columns: the
  // page measures the room, and says which of them stand beside the conversation.
  const css = read("web/src/team.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /[\s{;]order\s*:/);
  assert.doesNotMatch(css, /@(container|media)[^{]*(min|max)-width/);
  assert.match(css, /\.team\[data-rail="inline"\] \{ grid-template-columns: [^;]+ minmax\(0, 1fr\); \}/);
  assert.match(css, /\.team\[data-rail="inline"\]\[data-side="inline"\] \{ grid-template-columns: [^;]+ minmax\(0, 1fr\) auto; \}/);
  const page = read("web/src/TeamPage.tsx");
  assert.match(page, /const measure = \(\) => order\(pageParts\(room\.getBoundingClientRect\(\)\.width\)\);/);
  assert.match(page, /const railInline = parts\.includes\("streams"\);/);
  assert.match(page, /const sideInline = parts\.includes\("side"\);/);
  // The page writes them in that order too: the left column, the conversation, the overview.
  const at = ["<TeamRail", '<main className="team-main"', '<aside className="team-side"'].map((part) => page.indexOf(part));
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2]);
});

test("in a short room the conversation keeps its least, and nothing that stands under it can lie over it", () => {
  // The audit's two windows less the top bar, and the smallest the app opens in. Then the usual ones.
  for (const height of [270, 309, 430, 509, SHORT_ROOM - 1]) assert.equal(isShort(height), true, String(height));
  for (const height of [SHORT_ROOM, 669, 849]) assert.equal(isShort(height), false, String(height));
  const css = read("web/src/team.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (selector: string) =>
    css
      .split("}")
      .find((r) => r.split("{")[0].trim() === selector)
      ?.split("{")[1] ?? "";
  // The button that goes to the end has a row of its own under the feed, 32px of it, inside the least. In a short room it
  // stands beside the words, in a margin that is always kept for it, so nothing is laid out anew when it comes.
  assert.match(rule(".team-latest"), /flex: none;/);
  assert.doesNotMatch(rule(".team-latest"), /position:/, "it lies over nothing");
  assert.ok(Number(/min-height: (\d+)px/.exec(rule(".team-scroll-wrap"))?.[1]) >= 156, "the least, and the button under it");
  assert.ok(Number(/min-height: (\d+)px/.exec(rule(".team[data-short] .team-scroll-wrap"))?.[1]) >= 120, "the least in a short room");
  assert.match(rule(".team[data-short] .team-scroll"), /padding-inline-end: calc\(var\(--space-8\) \+ var\(--space-2\)\);/);
  assert.match(rule(".team[data-short] .team-latest"), /position: absolute; right: 18px;/);
  // The page keeps the conversation where it is in the window itself (useShort), and the browser doesn't do it as well.
  assert.match(rule(".team-main"), /overflow-anchor: none;/);
  // What experiments/team-page/short.cjs measures on the page rests on these: the least of the feed is its frame's,
  // the feed's own padding can't hold it open past that, and the strip shrinks before anything else does.
  assert.match(rule(".team-scroll"), /min-height: 0;/);
  assert.match(rule(".team-now"), /flex: 0 [1-9]\d* auto;/);
  assert.match(rule(".team-now"), /overflow-y: auto;/);
  // Where all of it is too much the column scrolls. A notice never shrinks, nor does the strip in its one line.
  assert.match(rule(".team-main"), /overflow: hidden auto;/);
  for (const part of [".team-top", ".team[data-short] .team-now"]) assert.match(rule(part), /flex: none;/, part);
  // The draft's field takes what the page measured is left for it (useShort), and never less than its line.
  assert.match(rule(".team .ui-composer textarea"), /max-height: min\(240px, 34vh, max\(26px, var\(--team-field, calc\(100vh - 460px\)\)\)\);/);
  // The strip stands beside the composer's footer. In it, it couldn't give way, and it lay over the conversation.
  const page = read("web/src/TeamPage.tsx");
  const [feed, strip, footer] = ["</Scroller>", "<TeamNow", '<footer className="team-compose">'].map((part) => page.indexOf(part));
  assert.ok(feed > 0 && feed < strip && strip < footer);
  assert.match(page, /data-short=\{short \|\| undefined\}/);
});

test("every wake-up that waits has its reason in words, also one a later engine adds", () => {
  const data = teamSample("run");
  const [, held] = data.wakes!;
  const rows = (...wakes: Array<Partial<TeamWake>>) =>
    wakeRows({ ...data, wakes: wakes.map((w, i) => ({ ...held, id: `w${i}`, ...w })) }).map((r) => [r.value, r.tone]);
  for (const hold of WAKE_HOLDS) assert.deepEqual(rows({ hold })[0][0], WAKE_HOLD[hold]);
  // The session whose turn it waits for is named, until that turn is over.
  assert.deepEqual(rows({ hold: "folder-busy" }, { hold: "folder-busy", heldBy: held.recipient }), [
    ["Another session is in a turn in the same folder", "neutral"],
    ["Claude Code · Docs and reviews is in a turn in the same folder", "neutral"],
  ]);
  // One whose provider stopped its session says when it is asked again, where the engine says so.
  const askAgainAt = Date.now() + 20 * 60_000;
  assert.deepEqual(rows({ hold: "usage-limit", askAgainAt }, { hold: "usage-limit" }), [
    [`Its session reached a usage limit. Asked again after ${clock(askAgainAt)}`, "neutral"],
    ["Its session reached a usage limit", "neutral"],
  ]);
  assert.equal(wakeHold("a-later-hold"), "Waits, for a reason this page has no words for");
  // One word of the engine's stands for several things, some of which pass by themselves: none of them is claimed.
  const notNow = (messaging: boolean) => wakeRows({ ...data, messaging, wakes: [{ ...held, hold: "not-permitted" }] })[0];
  assert.equal(notNow(true).value, "Can't be done now");
  assert.match(notNow(true).note, /may have lost its access, .* or have used up its task writes for this minute\. It is tried again by itself\.$/);
  assert.equal(notNow(false).value, "Agent messaging is off");
  assert.doesNotMatch(notNow(false).note, /may have lost its access/);
  // Only what the owner may have to lift is marked for them: a closed session, tools not loaded, billing, permission.
  assert.deepEqual(
    WAKE_HOLDS.filter((hold) => rows({ hold })[0][1] === "warning"),
    ["closed", "not-ready", "billing", "not-permitted"],
  );
  const reasons = [...WAKE_REASONS, "a-later-reason"].map((reason) => wakeFor({ causes: [{ ...held.causes[0], reason: reason as never }] }));
  assert.equal(new Set(reasons).size, reasons.length);
  assert.deepEqual([reasons[WAKE_REASONS.indexOf("work-open")], reasons.at(-1)], ["about unfinished work", "about something this page has no words for"]);
  for (const words of reasons) assert.doesNotMatch(words, /undefined/);
  assert.equal(needsOwner("a-later-mark"), "Agent Connector marked it as yours to decide.");
  // Sent ones stay in view until they are answered; an unanswered one until a later one goes to the same session.
  assert.deepEqual(rows({ hold: null }, { state: "sent", hold: null, sentAt: 1 }, { state: "answered", hold: null }), [
    ["Goes out next", "neutral"],
    ["Sent, not read yet", "info"],
  ]);
  const unanswered = { state: "unanswered" as const, hold: null, sentAt: 1 };
  assert.deepEqual(rows(unanswered), [["Not answered", "warning"]]);
  assert.deepEqual(rows({ state: "answered", hold: null }, unanswered), []);
  // Several events for one session are one line, as they will be one wake-up.
  const cause = (reason: string) => ({ ...held.causes[0], reason: reason as never });
  const unsent = [
    { recipient: null, cause: cause("task-done") },
    { recipient: null, cause: cause("plan-decided") },
    { recipient: held.recipient, cause: cause("review-ready") },
  ];
  assert.deepEqual(
    wakeRows({ ...data, wakes: [], unsent }).map((r) => [r.label, r.value, r.note]),
    [
      ["The run's leader", "No leader to tell", "A wake-up about a finished task and about your decision on the plan."],
      ["Claude Code · Docs and reviews", "Not sent yet", "A wake-up about work ready for review."],
    ],
  );
});

test("a task's controls are what the engine says the owner can do now, each made for what the page shows", () => {
  const data = teamSample("run");
  const task = (id: string) => data.tasks.find((t) => t.id === id)!;
  const acts = (id: string) => taskActs(data, task(id)).map((a) => [a.act, a.label, a.subject]);
  assert.deepEqual(acts("t-sessions"), [
    ["confirm", "Confirm it's done", "shown:proposal-sessions"],
    ["clear-mark:sensitive-change", "Accept the changed files", "mark-t-sessions"],
    ["decline", "Decline it", "proposal-sessions"],
    ["end-claim", "End its claim", "claim-sessions"],
  ]);
  assert.deepEqual(acts("t-progress"), [["approve-task", "Approve as it now stands", "2"]]);
  assert.deepEqual(acts("t-guide"), []);
  // What can't be taken back is asked first, and says what it does and doesn't do.
  for (const a of taskActs(data, task("t-sessions"))) assert.equal(a.danger === true, a.question !== undefined, a.act);
  // Nothing the engine doesn't name is offered, and from an engine that names nothing only what every one takes.
  const none = { ...data, taskStates: { "t-sessions": { ...data.taskStates!["t-sessions"], can: [] } } };
  assert.deepEqual(taskActs(none, task("t-sessions")), []);
  assert.deepEqual(
    data.tasks.flatMap((t) => taskActs({ ...data, taskStates: null }, t).map((a) => [t.id, a.act])),
    [["t-progress", "approve-task"]],
  );
  // Each reason the engine marks a task with has a control that settles it.
  for (const reason of NEEDS_OWNER_REASONS) {
    const can = reason === "unassignable" ? ["offer-again", "clear-mark"] : ["clear-mark"];
    const marked = {
      ...data,
      taskStates: { "t-stay": { ...data.taskStates!["t-stay"], needsOwner: [reason], mark: "m", can, listed: { id: "held:1", reason, at: 1, last: null } } },
    };
    assert.deepEqual(
      taskActs(marked, task("t-stay")).map((a) => a.act),
      [reason === "unassignable" ? "offer-again" : `clear-mark:${reason}`],
      reason,
    );
  }
});

// The same reviewer session across rounds (docs/team-headless-sessions.md): the one fact the page adds to a task's
// review history.
test("a task's review rounds say whether each reviewer was the same session, the same one resumed, or a replacement and why", () => {
  const data = teamSample("run");
  const task = data.tasks[0];
  const [first, other] = data.sessions.map((s) => s.session);
  assert.ok(first && other && first !== other);
  const round = (n: number, reviewer: string, verdict: string, continuity: "first" | "same" | "resumed" | "replaced", reason?: string) => ({
    review: `r${n}`,
    reviewer,
    verdict,
    at: n,
    continuity,
    ...(reason && { reason }),
  });
  const withRounds = (rounds: ReturnType<typeof round>[] | undefined): TeamPageData => ({
    ...data,
    taskStates: { ...data.taskStates, [task.id]: { ...(data.taskStates?.[task.id] as TeamTaskView), reviewRounds: rounds } },
  });
  const said = (rounds: ReturnType<typeof round>[] | undefined) => reviewerRounds(withRounds(rounds), task);
  // Nothing to compare in one round, and an engine from before this tells none.
  assert.deepEqual(said(undefined), []);
  assert.deepEqual(said([round(1, first, "approved", "first")]), []);

  const lines = said([
    round(1, first, "changes-requested", "first"),
    round(2, first, "changes-requested", "same"),
    round(3, first, "changes-requested", "resumed"),
    round(4, other, "changes-requested", "replaced", "gone"),
    round(5, first, "changes-requested", "replaced"),
    round(6, other, "approved", "replaced", "a-reason-from-a-newer-engine"),
  ]);
  assert.deepEqual(
    lines.map((l) => [l.id, l.tone, l.value, l.note]),
    [
      ["r1", "neutral", "Asked for changes · first review", undefined],
      ["r2", "neutral", "Asked for changes · same reviewer session", undefined],
      ["r3", "success", "Asked for changes · same reviewer session, resumed", undefined],
      ["r4", "warning", "Asked for changes · reviewer replaced", "The earlier session wasn't resumed because its client no longer had that conversation."],
      // Replaced with no attempt to resume, and for a reason this page doesn't know: the fact alone.
      ["r5", "warning", "Asked for changes · reviewer replaced", undefined],
      ["r6", "warning", "Approved · reviewer replaced", undefined],
    ],
  );
  // Each round names its reviewer as the page names that session everywhere.
  assert.deepEqual(
    lines.map((l) => l.label),
    [first, first, first, other, first, other].map((key, i) => `Round ${i + 1} · ${sessionName(data, key)}`),
  );
});

// The page composes web/src/ui: no control, notice or colour of its own (docs/ui-components.md).
test("the Team page draws no control of its own, and its stylesheet uses only tokens and colour roles", () => {
  for (const file of ["TeamPage.tsx", "TeamPlan.tsx", "TeamParts.tsx", "TeamSetting.tsx", "TeamRail.tsx", "TeamComposer.tsx", "TeamNow.tsx", "TeamRoom.tsx"]) {
    const page = read(`web/src/${file}`);
    for (const tag of ["button", "select", "textarea", "input", "details", "dialog"])
      assert.doesNotMatch(page, new RegExp(`<${tag}\\b`), `${file} draws its own <${tag}>`);
    assert.doesNotMatch(page, /\bstyle=\{/, `${file} sets an inline style`);
  }
  const css = read("web/src/team.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.deepEqual(css.match(/#[0-9a-f]{3,8}\b/gi) ?? [], [], "a literal colour in team.css");
  assert.deepEqual(css.match(/\brgba?\(|\bhsla?\(/gi) ?? [], []);
  const known = new Set([...(read("web/src/ui/tokens.css") + read("web/src/styles.css")).matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
  // One is no token: what the page measures for the draft's field, and sets itself.
  for (const [, name] of read("web/src/TeamPage.tsx").matchAll(/main\.style\.setProperty\("(--team-[\w-]+)"/g)) known.add(name);
  assert.deepEqual(
    [...new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]))].filter((name) => !known.has(name)),
    [],
  );
  const literal: string[] = [];
  for (const [, property, value] of css.matchAll(/([\w-]+)\s*:\s*([^;{}]+)/g)) {
    if (!/^(margin|padding|gap|row-gap|column-gap|font-size|border-radius|animation|transition)(-[\w-]+)?$/.test(property)) continue;
    if (value.replace(/\bvar\([^)]*\)/g, "").match(/-?\d*\.?\d+(px|ms|s|rem|em)\b/)) literal.push(`${property}: ${value.trim()}`);
  }
  assert.deepEqual(literal, [], "a literal length in team.css: use a token");
});
