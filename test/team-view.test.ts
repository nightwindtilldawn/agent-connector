// The Team page (web/src/TeamPage.tsx, docs/team.md): what it says about its data, in each of its states; that it
// exists only where the owner turned Team on; that sample data shows only behind the development switch; and that
// its stylesheet places things with the design tokens and draws no colour of its own.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { TEAM_MODES, WAKE_HOLDS, NEEDS_OWNER_REASONS } from "../src/api-types.ts";
import { TEAM_PAGE_SCHEMA, type TeamEntry, type TeamPageData } from "../web/src/team-contract.ts";
import { SAMPLE_STATES, isSampleState, teamSample } from "../web/src/team-sample.ts";
import { SAMPLE_ONLY, act, loadTeam, sampleState } from "../web/src/team-source.ts";
import {
  NEEDS_OWNER,
  WAKE_HOLD,
  changedAfterApproval,
  conversation,
  criterionClaims,
  firstLines,
  heldWakes,
  leaderMode,
  leaderState,
  needs,
  notices,
  pageState,
  planWarning,
  runMeter,
  sessionName,
  streamRows,
  taskState,
  teamShown,
  troubledTurns,
  updateText,
  wakeFor,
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
});

test("the workbench draws the Team view, and the control that opens it, only under that check", () => {
  const workbench = read("web/src/Workbench.tsx");
  assert.equal(workbench.match(/<TeamPage\b/g)?.length, 1);
  const check = workbench.indexOf("const teamOn = teamShown(board.projects.find((p) => p.project === project.id));");
  assert.ok(check > 0, "the project page reads the project's own setting");
  // Everything Team adds to the workbench is inside the project page's branch, behind `teamOn`.
  assert.ok(workbench.indexOf("const pageViews = teamOn && (") > check);
  assert.ok(workbench.indexOf("if (teamOn && loc.team)") > check);
  assert.ok(workbench.indexOf("<TeamPage") > workbench.indexOf("if (teamOn && loc.team)"));
  // A visit never starts on it: no place the workbench makes by itself sets `team`.
  assert.deepEqual(workbench.match(/team: (?!v === "team")[^,}]*/g) ?? [], [], "only the owner's choice opens the Team view");
});

test("sample data shows only behind the switch, and is loaded only then", async () => {
  assert.equal(sampleState(""), null);
  assert.equal(sampleState("?session=claude%3As"), null);
  assert.equal(sampleState("?team-sample=paused"), "paused");
  for (const state of SAMPLE_STATES) assert.ok(isSampleState(state));
  assert.equal(isSampleState("made-up"), false);
  assert.equal(isSampleState(null), false);
  // The page and the workbench never import the samples: only the source does, lazily, when the switch is there.
  for (const file of ["web/src/TeamPage.tsx", "web/src/Workbench.tsx", "web/src/team-view.ts", "web/src/api.ts"])
    assert.doesNotMatch(read(file), /team-sample/, `${file} names the sample data`);
  const source = read("web/src/team-source.ts");
  assert.doesNotMatch(source, /^import .*team-sample/m, "the source imports the samples up front");
  assert.match(source, /await import\("\.\/team-sample\.ts"\)/);
  const shown = await loadTeam("C:\\synthetic\\alpha", undefined, "?team-sample=limit");
  assert.ok(shown.state === "ready" && shown.sample === "limit" && shown.data.project === "C:\\synthetic\\alpha");
  // An unknown state name shows the ordinary run, never an error and never real data.
  const other = await loadTeam("C:\\synthetic\\alpha", undefined, "?team-sample=nonsense");
  assert.ok(other.state === "ready" && other.sample === "run");
  // Nothing is sent from a sample page.
  assert.deepEqual(await act({ action: "pause-all", paused: true }, "?team-sample=run"), { ok: false, message: SAMPLE_ONLY });
});

test("every sample is a whole page of data in the contract's shape", () => {
  for (const state of SAMPLE_STATES) {
    const data = teamSample(state);
    assert.equal(data.schema, TEAM_PAGE_SCHEMA);
    const sessions = new Set(data.sessions.map((s) => s.session));
    const streams = new Set(data.workstreams.map((w) => w.id));
    const tasks = new Set(data.tasks.map((t) => t.id));
    for (const c of data.candidates) assert.ok(sessions.has(c), `${state}: candidate ${c}`);
    if (data.leader) assert.ok(sessions.has(data.leader.session), `${state}: the leader's session`);
    for (const t of data.tasks) {
      assert.ok(t.workstream === null || streams.has(t.workstream), `${state}: ${t.id}'s workstream`);
      for (const s of [t.holder, t.reviewer]) assert.ok(s === null || sessions.has(s), `${state}: ${t.id}'s session ${s}`);
      for (const r of t.needsOwner) assert.ok(NEEDS_OWNER_REASONS.includes(r));
    }
    for (const w of data.wakes) {
      assert.ok(sessions.has(w.recipient), `${state}: wake ${w.id}'s recipient`);
      for (const c of w.causes) assert.ok(c.task === null || tasks.has(c.task), `${state}: wake ${w.id}'s task`);
    }
    for (const e of data.conversation) if ("session" in e) assert.ok(sessions.has(e.session), `${state}: entry ${e.id}'s session`);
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
      ["ended", "ended"],
    ],
  );
  assert.deepEqual(titles("run"), [], "a run that is fine says nothing at the top");
  assert.deepEqual(titles("paused"), ["This run is paused"]);
  assert.deepEqual(titles("paused-all"), ["Everything is paused"]);
  assert.deepEqual(titles("limit"), ["The turn limit is reached"]);
  assert.deepEqual(titles("nothing"), ["Nothing to do right now"]);
  assert.deepEqual(titles("ended"), ["This run has ended"]);
  assert.deepEqual(titles("subscription-only"), ["Subscription Only holds some agents"]);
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
  assert.match(state("no-leader").note ?? "", /Choose a session to lead/);
  assert.match(leaderState({ ...teamSample("no-leader"), candidates: [] }).note ?? "", /No session of this project is open/);
  assert.equal(state("leader-closed").state, "closed");
  assert.match(state("leader-closed").note ?? "", /doesn't open a closed session/);
  // A leader appointed before Team keeps the actions it was given, so the page asks the owner to appoint it again.
  assert.equal(state("reappoint").state, "reappoint");
  assert.match(state("reappoint").note ?? "", /Choose it again/);
  // Offering needs corroborated identity and the action: anything less proposes, and the owner assigns.
  assert.equal(leaderMode({ trust: "corroborated" }, ["offer", "propose", "oversee"]), "Assigns directly");
  assert.equal(leaderMode({ trust: "corroborated" }, ["propose"]), "Proposes for approval");
  assert.equal(leaderMode({ trust: "routing" }, ["offer", "propose"]), "Proposes for approval");
  assert.equal(leaderMode({ trust: null }), "Proposes for approval");
  assert.equal(leaderMode(undefined), "Proposes for approval");
  const data = teamSample("run");
  assert.equal(sessionName(data, "codex:sample-auth"), "Codex · Auth");
  assert.equal(sessionName(data, "grok:unknown"), "grok:unknown");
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
  const two = structuredClone(data);
  two.plans.push({ plan: { ...two.plans[1].plan, id: "plan-3", revision: 3 }, warnings: [] });
  assert.deepEqual(
    needs(two, null)
      .filter((n) => n.kind === "plan")
      .map((n) => n.id),
    ["plan:plan-3"],
  );
  // A task marked for the owner needs them only once its work is proposed.
  const early = structuredClone(data);
  for (const t of early.tasks) if (t.id === "t-sessions") t.proposal = null;
  assert.ok(!needs(early, null).some((n) => n.id === "confirm:t-sessions"));
  // A waiting wake-up is not a decision: it shows under the run's status with why it waits.
  assert.deepEqual(
    heldWakes(data).map((w) => [w.id, WAKE_HOLD[w.hold ?? "paused"]]),
    [["wake-held", "An earlier wake-up to this session hasn't settled"]],
  );
  assert.equal(wakeFor(data.wakes[0]), "about work ready for review");
  assert.equal(wakeFor({ ...data.wakes[0], causes: [] }), "with no cause left");
  // An ended run asks for nothing about its plan or its changed tasks.
  const ended = { ...structuredClone(data), run: { ...data.run!, state: "ended" as const, reason: "stopped" as const } };
  assert.ok(!needs(ended, null).some((n) => n.kind === "plan" || n.kind === "changed"));
  // Every reason and every hold has its sentence.
  for (const r of NEEDS_OWNER_REASONS) assert.ok(NEEDS_OWNER[r].length > 10);
  for (const h of WAKE_HOLDS) assert.ok(WAKE_HOLD[h].length > 3);
});

test("a task that changed after approval says so before anything else about it", () => {
  const data = teamSample("run");
  const task = (id: string) => data.tasks.find((t) => t.id === id)!;
  assert.equal(changedAfterApproval(task("t-progress")), true);
  assert.equal(changedAfterApproval(task("t-reset")), false);
  assert.deepEqual(
    data.tasks.map((t) => [t.id, taskState(t).label]),
    [
      ["t-reset", "In review"],
      ["t-stay", "Waiting on another task"],
      ["t-sessions", "Yours to confirm"],
      ["t-upload", "Blocked"],
      ["t-progress", "Changed after approval"],
      ["t-retry", "Sent back twice"],
      ["t-guide", "Done"],
    ],
  );
  // A done task is done, whatever it was marked with.
  assert.equal(taskState({ ...task("t-retry"), column: "done" }).label, "Done");
  assert.equal(taskState({ ...task("t-reset"), proposal: { id: "p", verdict: "changes-requested" } }).label, "Changes requested");
});

test("workstreams show progress and how many items need the owner", () => {
  const rows = streamRows(teamSample("run"));
  assert.deepEqual(
    rows.map((r) => [r.id, r.name, r.note, r.needs]),
    [
      [null, "All workstreams", "1 of 7 done, 1 blocked, 3 in review", 7],
      ["ws-login", "Login fixes", "0 of 3 done, 2 in review", 3],
      ["ws-mobile", "Mobile app", "0 of 3 done, 1 blocked, 1 in review", 4],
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
  assert.deepEqual(criterionClaims({ text: "x", worker: "met", reviewer: "confirmed" }), { worker: "says met", reviewer: "confirmed", tone: "success" });
  assert.deepEqual(criterionClaims({ text: "x", worker: "met", reviewer: "not-met" }), { worker: "says met", reviewer: "not met", tone: "warning" });
  assert.deepEqual(criterionClaims({ text: "x", worker: null, reviewer: null }), { worker: "nothing reported", reviewer: "not checked", tone: "neutral" });
  assert.equal(criterionClaims({ text: "x", worker: "not-applicable", reviewer: null }).worker, "says not applicable");
});

test("an update shows its report summary, or the first lines of the reply, and never a rewritten one", () => {
  const update = (summary: string | null, original: string | null) =>
    updateText({ kind: "update", id: "u", at: 1, session: "s", task: null, workstream: null, summary, original });
  assert.deepEqual(update("Fixed. Ready for review.", "The long reply."), { summary: "Fixed. Ready for review.", original: "The long reply." });
  // No summary: the reply's own first two lines, joined, and the whole reply on request.
  assert.deepEqual(update(null, "Line one.\n\n  Line two.  \nLine three."), {
    summary: "Line one. Line two.",
    original: "Line one.\n\n  Line two.  \nLine three.",
  });
  // Nothing more to open when the original says the same.
  assert.deepEqual(update(null, "One line."), { summary: "One line.", original: null });
  assert.deepEqual(update(null, null), { summary: "Sent an update with no text.", original: null });
  const long = firstLines(`${"word ".repeat(100)}end`);
  assert.ok(long.length <= 241 && long.endsWith("…") && !long.includes("  "), "a long first line is cut at a word");
  assert.equal(firstLines("x".repeat(500)).length, 241);
});

test("one conversation: updates gathered, a filter over the same lines, and the leader change marked", () => {
  const data = teamSample("run");
  const shape = (filter: string | null) =>
    conversation(data, filter).map((b) => (b.kind === "updates" ? `updates:${b.entries.map((e) => e.id).join("+")}` : `${b.entry.kind}:${b.entry.id}`));
  assert.deepEqual(shape(null), ["owner:c1", "run:c2", "leader-changed:c3", "leader-said:c4", "run:c5", "updates:c6+c7+c8", "leader-said:c9"]);
  // Filtered: the owner's words, the leader change and the run's lines stay; other workstreams' lines go.
  assert.deepEqual(shape("ws-mobile"), ["owner:c1", "run:c2", "leader-changed:c3", "run:c5", "updates:c7"]);
  assert.deepEqual(shape("ws-login"), ["owner:c1", "run:c2", "leader-changed:c3", "run:c5", "updates:c6", "leader-said:c9"]);
  // Out-of-order entries are shown oldest first, and updates apart in time by another line stay apart.
  const mixed: TeamEntry[] = [
    { kind: "update", id: "b", at: 30, session: "s", task: null, workstream: null, summary: "b", original: null },
    { kind: "owner", id: "o", at: 20, text: "go on" },
    { kind: "update", id: "a", at: 10, session: "s", task: null, workstream: null, summary: "a", original: null },
  ];
  const page: TeamPageData = { ...data, conversation: mixed };
  assert.deepEqual(
    conversation(page, null).map((b) => (b.kind === "updates" ? b.entries.map((e) => e.id).join("+") : b.entry.id)),
    ["a", "o", "b"],
  );
  assert.deepEqual(
    troubledTurns(data).map((t) => [t.id, t.ended]),
    [[41, "interrupted"]],
    "an open turn is not a troubled one",
  );
});

test("a plan's card says what the owner should know before approving", () => {
  assert.match(planWarning({ code: "name-conflict", subject: "Login fixes" }), /already exists/);
  assert.match(planWarning({ code: "reviews-advisory", subject: "Codex" }), /Codex's reviews don't count in this project/);
  assert.match(planWarning({ code: "routing-worker", subject: "Codex · Auth" }), /without a card from you/);
  assert.match(planWarning({ code: "billing-held", subject: "Codex" }), /Billing would refuse/);
});

// The page composes web/src/ui: no control, notice or colour of its own (docs/ui-components.md).
test("the Team page draws no control of its own, and its stylesheet uses only tokens and colour roles", () => {
  const page = read("web/src/TeamPage.tsx");
  for (const tag of ["button", "select", "textarea", "input", "details", "dialog"])
    assert.doesNotMatch(page, new RegExp(`<${tag}\\b`), `TeamPage draws its own <${tag}>`);
  assert.doesNotMatch(page, /\bstyle=\{/, "TeamPage sets an inline style");
  const css = read("web/src/team.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.deepEqual(css.match(/#[0-9a-f]{3,8}\b/gi) ?? [], [], "a literal colour in team.css");
  assert.deepEqual(css.match(/\brgba?\(|\bhsla?\(/gi) ?? [], []);
  const known = new Set([...(read("web/src/ui/tokens.css") + read("web/src/styles.css")).matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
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
