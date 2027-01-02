// The Team page's tasks and wake-ups on the engine's own answers (docs/team.md, "The Team page"): each reason a run's
// task can wait for the owner, in one sentence, with a control that settles it; and each wake-up, with why it waits.
// Every state here is made by the engine from what a session or the owner did. No agent runs.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { type Board, CLEARABLE_REASONS, type NeedsOwnerReason, type PlanTask, type TaskStatus, type TeamFinding, type TeamTaskView } from "../src/api-types.ts";
import { NOTES_AT_CAP } from "../src/working-claims.ts";
import { api } from "../web/src/api.ts";
import { notApplied } from "../web/src/confirmation.ts";
import { effects, ownerRecord, TaskForms } from "../web/src/taskForms.ts";
import { workspace, planStatus, planBlocked, needsOwner as planNeedsOwner } from "../web/src/workspace.ts";
import { pressStep } from "../web/src/ui/press-state.ts";
import { composeTeam, type TeamContext } from "../web/src/team-compose.ts";
import { assignments } from "../web/src/team-activity.ts";
import { rosterInput } from "../web/src/team-room.ts";
import type { TeamAction, TeamAnswers, TeamPageData } from "../web/src/team-contract.ts";
import { act, loadTeam } from "../web/src/team-source.ts";
import {
  absentParts,
  adriftAs,
  advised,
  approvalText,
  asideAs,
  blockedAs,
  canReassign,
  changedText,
  confirmWaits,
  conversation,
  criterionClaims,
  criterionSaid,
  earlierVerdicts,
  foundByRun,
  foundLines,
  foundOn,
  fromRun,
  inEarlier,
  leaderChange,
  leaderLabel,
  leaderState,
  markSaid,
  marksOf,
  messagingOff,
  needs,
  notices,
  pageState,
  reviewSilent,
  startLeaders,
  leaderUntold,
  stoppedAs,
  streamRows,
  taskActs,
  taskState,
  turnsCounted,
  updateText,
  waitsAs,
  clock,
  wakeRows,
  whyYours,
} from "../web/src/team-view.ts";
import { NOTED_WAIT } from "../src/team-waits.ts";
import { type Player, planTask, ROLE, teamWorld } from "./team-page-world.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-work-page-"));
const real = globalThis.fetch;
// The page's requests read the workbench's key from here, as in a browser. The test's own client adds it.
const kept = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(async () => {
  await vite.close();
  globalThis.fetch = real;
  if (kept) Object.defineProperty(globalThis, "localStorage", kept);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** A run of one approved plan, with a reviewer who may review, and the page reading it over the owner's routes. */
async function started(
  name: string,
  tasks: (key: (p: Player) => string) => PlanTask[],
  more: { reviewer?: boolean; before?: (w: ReturnType<typeof teamWorld>) => void } = {},
) {
  const port = await freePort();
  const world = teamWorld(mkdtempSync(join(root, `${name}-`)), { port, webDir: join(root, "none"), workbenchKey: WORKBENCH_KEY, instance: WORKBENCH_INSTANCE });
  await world.ready();
  const base = `http://127.0.0.1:${port}`;
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  globalThis.fetch = (input, init = {}) => {
    const method = init.method ?? "GET";
    sent.push({ method, path: String(input), body: init.body === undefined ? null : JSON.parse(String(init.body)) });
    return real(base + String(input), wb({ ...init, headers: { ...(init.headers as Record<string, string>), ...(method === "POST" && { origin: base }) } }));
  };
  world.claims.setSettings(world.project, { mode: "ask", team: "ask" });
  const leader = (await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead)).designation;
  if (more.reviewer !== false) await world.claims.designate(world.project, world.keyOf("docs"), ROLE.review);
  const run = world.runs.start(world.project, { goal: "Get login stable.", leader });
  await world.propose("lead", { workstream: { create: { name: "Login fixes", purpose: "" } }, tasks: tasks(world.keyOf) });
  more.before?.(world);
  const plan = world.plans.waitingFor(run.id)!;
  await world.claims.readWaiting(world.plans.named(plan.id));
  world.plans.approve(plan.id, plan.revision);
  await world.settled();
  /** The two things the page puts together: what the workbench holds, and the page's own answers. Each is read by itself. */
  const board = async () => (await (await real(`${base}/api/v1/working-state/board?context=workbench`, wb())).json()) as Board;
  const answers = async (): Promise<TeamAnswers> => {
    await world.settled();
    const load = await loadTeam(world.project, undefined, "");
    assert.ok(load.state === "ready", JSON.stringify(load));
    return load.answers;
  };
  const page = async (earlier: { board?: Board; answers?: TeamAnswers; requests?: TeamContext["requests"] } = {}): Promise<TeamPageData> => {
    // The page's read asks for the board with the runs. The two are still two answers, and either can be the older:
    // a test gives the one it kept, and the other is read now.
    const read = earlier.answers ?? (await answers());
    return composeTeam(
      { ...read, board: earlier.board ?? (earlier.answers ? await board() : read.board) },
      {
        project: world.project,
        sessions: (await api.sessions()).map((s) => ({ key: s.key, agent: s.agent, title: s.title, state: s.state, working: false })),
        placed: new Map(world.streams.snapshot().tasks.map((t) => [t.task, t.workstream])),
        requests: earlier.requests ?? [],
        agentName: (id) => ({ claude: "Claude Code", codex: "Codex" })[id] ?? id,
      },
    );
  };
  const id = (key: string) => world.runs.tasks(run.id).find((t) => t.key === key)!.task;
  const task = (data: TeamPageData, key: string) => data.tasks.find((t) => t.key === key)!;
  const label = (data: TeamPageData, key: string) => taskState(data, task(data, key)).label;
  const needsOf = (data: TeamPageData, key: string) => needs(data, null).flatMap((n) => ("task" in n && n.task === id(key) ? [n.kind] : []));
  /** The owner presses a control the page draws for this task: it must be there, and the engine must accept it. */
  const press = async (data: TeamPageData, key: string, what: string) => {
    const found = taskActs(data, task(data, key)).find((a) => a.act === what);
    assert.ok(found, `${key} has "${what}": ${taskActs(data, task(data, key)).map((a) => a.act)}`);
    sent.length = 0;
    assert.deepEqual(await act(found.action, ""), { ok: true });
    await world.settled();
    return sent.splice(0);
  };
  /** The named session takes the plan's offer it was made. */
  const accept = async (p: Player, key: string): Promise<string> => {
    const offer = (await world.call(p, "list_tasks")).tasks.find((t: { id: string }) => t.id === id(key))?.offer;
    assert.ok(offer, `${p} sees an offer of ${key}`);
    return (await world.call(p, "claim_task", { task: id(key), offer: offer.id })).claim;
  };
  const propose = async (p: Player, key: string, claim: string, not: "met" | "not-applicable" = "met") => {
    const revision = world.state.task(id(key))!.revision;
    const second = not === "met" ? { index: 1, status: "met", evidence: [0] } : { index: 1, status: "not-applicable", reason: "There is no new account here." };
    await world.call(p, "report_progress", {
      claim,
      proposal: {
        revision,
        evidence: [{ label: "tests", ref: "npm test" }],
        report: { revision, criteria: [{ index: 0, status: "met", evidence: [0] }, second], summary: "Done.", limitations: "None." },
      },
    });
  };
  const review = async (key: string, verdict: "approved" | "changes-requested", proposal?: string) => {
    const designation = (await world.call("docs", "list_tasks")).designations[0].id;
    const taken = await world.call("docs", "review_task", { designation, proposal: proposal ?? (await page()).taskStates![id(key)].proposal!.id });
    const findings = verdict === "approved" ? [] : [{ blocking: true, criterion: 0, text: "It fails for an old account." }];
    await world.call("docs", "review_task", { review: taken.review, verdict, findings, summary: "Looked." });
  };
  return { world, run, leader, page, board, answers, id, task, label, needsOf, press, accept, propose, review, sent };
}

const one =
  (more: Partial<PlanTask> = {}) =>
  (key: (p: Player) => string) => [planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs"), ...more })];
const RUNS = "/api/v1/working-state/runs";
const posted = (path: string, body: unknown) => ({ method: "POST", path, body });

test("a plan's tasks are offered, held, reviewed and completed by the engine, and the page says each without asking the owner for anything", async () => {
  const s = await started("through", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs"), dependencies: ["reset"] }),
  ]);
  try {
    let data = await s.page();
    assert.deepEqual(absentParts(data), [], "everything Team does is reported");
    assert.deepEqual([s.label(data, "reset"), s.label(data, "stay")], ["Offered", "Waiting on another task"]);
    assert.deepEqual(notices(data), [], "nobody is told to assign what the engine offers by itself");
    assert.match(approvalText(data), /A task that names a session is offered to it once it can start/);
    assert.doesNotMatch(approvalText(data), /assign each one in Plan/);
    const before = Date.now();
    const claim = await s.accept("auth", "reset");
    data = await s.page();
    // It was taken, and nothing more is known. Once its session has reported on it, it may be working: its client runs, and
    // nothing it logged says that a turn is on.
    assert.deepEqual([s.label(data, "reset"), s.task(data, "reset").holder, needs(data, null)], ["Claimed", s.world.keyOf("auth"), []]);
    await s.world.call("auth", "report_progress", { claim, note: "I can see the wrong expiry in the log." });
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), needs(data, null)], ["May be working", []]);
    await s.propose("auth", "reset", claim);
    data = await s.page();
    // A review that is on its way is not the owner's to do.
    assert.deepEqual([s.label(data, "reset"), whyYours(data, s.task(data, "reset")), needs(data, null)], ["In review", [], []]);
    const waiting = workspace(await s.board(), [], [], s.world.streams.snapshot()).taskById(s.id("reset"));
    assert.equal(planNeedsOwner(waiting), false, "the option to confirm does not transfer a named review to the owner");
    assert.equal(planStatus(waiting), "Awaiting review");
    await s.world.turn("auth", before, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.label(data, "stay")], ["Done, after its review", "Offered"]);
    assert.deepEqual(needs(data, null), []);
  } finally {
    await s.world.stop();
  }
});

test("an offer or a claim that ended waits for the owner, who offers it again with one press", async () => {
  const s = await started("again", one());
  try {
    // The session gives the offer back.
    const offer = (await s.world.call("auth", "list_tasks")).tasks.find((t: { id: string }) => t.id === s.id("reset")).offer.id;
    await s.world.call("auth", "release_task", { offer });
    let data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Offer declined", ["stopped"]]);
    const { id: held } = data.taskStates![s.id("reset")].listed!;
    assert.match(held ?? "", /^held:/);
    const before = taskActs(data, s.task(data, "reset")).find((a) => a.act === "offer-again")!;
    assert.deepEqual(await s.press(data, "reset", "offer-again"), [posted(RUNS, { action: "offer-again", task: s.id("reset"), held })]);
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), needs(data, null)], ["Offered", []]);
    // Given back once more: the press made for the first time answers nothing now, and the button is another one.
    const again = (await s.world.call("auth", "list_tasks")).tasks.find((t: { id: string }) => t.id === s.id("reset")).offer.id;
    await s.world.call("auth", "release_task", { offer: again });
    const late = await act(before.action, "");
    assert.ok(!late.ok && /changed since the page showed it\. Look again/.test(late.message), JSON.stringify(late));
    data = await s.page();
    assert.notEqual(taskActs(data, s.task(data, "reset")).find((a) => a.act === "offer-again")!.subject, before.subject);
    await s.press(data, "reset", "offer-again");

    // The owner ends the claim of the session that took it.
    const claim = await s.accept("auth", "reset");
    data = await s.page();
    const end = taskActs(data, s.task(data, "reset")).find((a) => a.act === "end-claim")!;
    assert.ok(end.danger && /stops holding/.test(end.question ?? "") && end.subject === claim, "asked first, about that claim");
    assert.deepEqual(await s.press(data, "reset", "end-claim"), [posted("/api/v1/working-state/claims", { action: "revoke", claim })]);
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Claim ended", ["stopped"]]);
    await s.press(data, "reset", "offer-again");
    assert.equal(s.label(await s.page(), "reset"), "Offered");
  } finally {
    await s.world.stop();
  }
});

test("a task whose session can't be offered it says so, and offering it again after that session is back works", async () => {
  const s = await started("unassignable", one(), { before: (w) => w.close("auth") });
  try {
    const data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Couldn't be offered", ["unassignable"]]);
    s.world.open("auth");
    await s.press(data, "reset", "offer-again");
    assert.deepEqual([s.label(await s.page(), "reset"), needs(await s.page(), null)], ["Offered", []]);
  } finally {
    await s.world.stop();
  }
});

test("a change that needs the owner is shown with the files, and either confirming or letting the review stand settles it", async () => {
  const s = await started("sensitive", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs") }),
  ]);
  try {
    for (const [p, key, path] of [
      ["auth", "reset", "src/billing/price.ts"],
      ["mobile", "stay", "src/old.ts"],
    ] as const) {
      const at = Date.now();
      await s.propose(p, key, await s.accept(p, key));
      await s.world.turn(p, at, "finished", [{ path, status: key === "stay" ? "D" : "M" }]);
      await s.review(key, "approved");
    }
    let data = await s.page();
    for (const key of ["reset", "stay"]) assert.deepEqual([s.label(data, key), s.needsOf(data, key)], ["Yours to confirm", ["confirm"]], key);
    assert.deepEqual(foundLines(data, s.task(data, "reset")), ["Codex · Auth changed src/billing/price.ts (billing)."]);
    assert.deepEqual(foundLines(data, s.task(data, "stay")), ["Codex · Mobile deleted src/old.ts."]);
    assert.match(whyYours(data, s.task(data, "reset")).join(" "), /migrations, billing, authorization or a release, or deleted a file/);

    // Clearing the mark names what the page showed, and the review that approved it then completes it.
    const { mark } = data.taskStates![s.id("reset")];
    assert.ok(mark);
    assert.deepEqual(await s.press(data, "reset", "clear-mark:sensitive-change"), [
      posted(RUNS, { action: "clear-mark", task: s.id("reset"), mark, reason: "sensitive-change" }),
    ]);
    // Confirming is the owner's own completion.
    const { id: proposal, shown } = data.taskStates![s.id("stay")].proposal!;
    assert.deepEqual(await s.press(data, "stay", "confirm"), [posted("/api/v1/working-state/proposals", { action: "confirm", proposal, shown })]);
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.label(data, "stay")], ["Done, after its review", "Done"]);
    assert.equal(data.run?.state, "ended");
  } finally {
    await s.world.stop();
  }
});

test("however many files need the owner, the page says how many and has every one of them; of ordinary ones it has the first, and says how many more there are", async () => {
  const billing = Array.from({ length: 20 }, (_, i) => `src/billing/part-${i}.ts`);
  const s = await started("many", one());
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [
      ...billing.map((path) => ({ path, status: "M" })),
      { path: "db/migrations.sql", status: "A" },
      { path: "src/old.ts", status: "D" },
    ]);
    await s.review("reset", "approved");
    const data = await s.page();
    const task = s.task(data, "reset");
    const [found, ...rest] = foundOn(data, task);
    assert.equal(rest.length, 0);
    assert.equal(found.line, "Codex · Auth changed 21 files (20 billing, 1 migrations) and deleted 1 file.");
    assert.equal(found.files?.label, "All 22 files");
    assert.deepEqual(
      new Set(found.files?.names),
      new Set([...billing.map((path) => `${path} (billing)`), "db/migrations.sql (migrations)", "Deleted: src/old.ts"]),
    );
    assert.equal(found.files?.rest, null);
    // On its card and in its row alike.
    const { NeedCard, Tasks } = await vite.ssrLoadModule("/src/TeamPage.tsx");
    const given = {
      data,
      send: async () => true,
      control: () => ({ busy: false, disabled: false }),
      outcome: () => null,
      openTask() {},
      inPlan: () => false,
      seeTask() {},
      seePlan() {},
      seeLeader() {},
      openMessaging() {},
    };
    const need = needs(data, null).find((n) => n.kind === "confirm")!;
    for (const [where, html] of [
      ["card", renderToStaticMarkup(createElement(NeedCard, { ...given, need }))],
      ["row", renderToStaticMarkup(createElement(Tasks, { ...given, filter: null, open: task.id }))],
    ])
      for (const path of [...billing, "db/migrations.sql", "src/old.ts"]) assert.ok(html.includes(path), `${where}: ${path}`);

    const files = [
      { path: "src/billing.ts", status: "M", concern: "billing" },
      ...Array.from({ length: 20 }, (_, i) => ({ path: `src/${i}.ts`, status: "M", concern: null })),
    ];
    const shared = told(s, data, "reset", { found: [{ reason: "unassessed", why: "shared-folder", session: s.world.keyOf("auth"), files, more: 25 }] });
    const [short] = foundOn(shared, task);
    assert.equal(short.line, "In a folder Codex · Auth shared with another session, someone changed 46 files (1 billing).");
    assert.deepEqual(
      [short.files?.label, short.files?.names.length, /^The other 25 are ordinary files/.test(short.files?.rest ?? "")],
      ["21 of the 46 files", 21, true],
    );
    // The same number of others is another finding: neither is dropped for the other.
    const twice = [files.slice(0, 6), files.slice(6, 12)].map((some) => ({
      reason: "unassessed" as const,
      why: "shared-folder" as const,
      session: null,
      files: some,
    }));
    assert.equal(foundOn(told(s, data, "reset", { found: [twice[1], { ...twice[1], files: files.slice(12, 18) }] }), task).length, 2);
  } finally {
    await s.world.stop();
  }
});

test("a confirmation is for what the page showed: with something else found meanwhile it isn't applied, the page says so, and shows it", async () => {
  const s = await started("shown", one({ ownerOnly: true }));
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    const shown = await s.page();
    const confirm = taskActs(shown, s.task(shown, "reset")).find((a) => a.act === "confirm")!;
    await s.world.turn("auth", at, "finished", [{ path: "src/billing/price.ts", status: "M" }]);
    await s.review("reset", "approved");
    const answer = await act(confirm.action, "");
    assert.ok(!answer.ok && /^Not confirmed\. .*changed since the page showed it\. Look again/.test(answer.message), JSON.stringify(answer));
    assert.equal(s.world.state.task(s.id("reset"))!.status, "open");
    // The project's plan doesn't show what was found, and says where to look.
    const task = (await s.board()).tasks.find((t) => t.id === s.id("reset"))!;
    const onBoard = task.proposal!;
    assert.equal(onBoard.onTeamPage, true);
    const { TaskCard } = await vite.ssrLoadModule("/src/TaskCard.tsx");
    const card = renderToStaticMarkup(createElement(TaskCard, { task, byId: new Map(), act() {} }));
    assert.match(card, /Confirm it on the project’s Team page, which shows it/);
    assert.match(card, /<button[^>]* disabled="">Confirm done<\/button><button type="button" class="ui-button ui-button--sm">Decline<\/button>/);
    // What the board has names a place that only said so. It confirms nothing, and neither does a press that names nothing.
    for (const [shown, reason] of [
      [onBoard.shown, "team-findings"],
      [undefined, "not-shown"],
    ] as const) {
      const { result } = await api.decideProposal(onBoard.id, "confirm", shown);
      assert.deepEqual([result.state, result.reason], ["pending", reason]);
      assert.match(notApplied(result)!, /^Not confirmed\. [A-Z].+\.$/);
    }
    const now = await s.page();
    assert.deepEqual(foundLines(now, s.task(now, "reset")), ["Codex · Auth changed src/billing/price.ts (billing)."]);
    assert.notEqual(taskActs(now, s.task(now, "reset")).find((a) => a.act === "confirm")!.subject, confirm.subject, "another button");
    await s.press(now, "reset", "confirm");
    assert.equal(s.label(await s.page(), "reset"), "Done");
  } finally {
    await s.world.stop();
  }
});

test("what a late turn changed is measured after the page showed it: the press made before that accepts nothing, and the page shows the files", async () => {
  const s = await started("late-measured", one());
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    await s.world.turn("auth", at + 1, "finished");
    await s.world.housekeeping();
    const shown = await s.page();
    assert.deepEqual(s.needsOf(shown, "reset"), ["late"]);
    assert.match(foundLines(shown, s.task(shown, "reset")).join(" "), /changed files that weren't measured\.$/);
    const accept = taskActs(shown, s.task(shown, "reset")).find((a) => a.act === "clear-mark:late-change")!;
    const { id, started_at, ended_at } = s.world.db.prepare("SELECT id, started_at, ended_at FROM turn_records WHERE changes_id IS NULL").get() as Record<
      string,
      number
    >;
    const row = s.world.db
      .prepare("INSERT INTO turn_changes(session, turn_at, end_at, status, files) VALUES (?, ?, ?, 'complete', ?)")
      .run(s.world.keyOf("auth"), started_at, ended_at, JSON.stringify([{ path: "src/billing.ts", status: "M", attributed: true }])).lastInsertRowid;
    s.world.db.prepare("UPDATE turn_records SET changes = 'pending' WHERE id = ?").run(id);
    s.world.db.prepare("UPDATE turn_records SET changes = 'recorded', changes_id = ? WHERE id = ?").run(row, id);
    const answer = await act(accept.action, "");
    assert.ok(!answer.ok && /changed since the page showed it\. Look again/.test(answer.message), JSON.stringify(answer));
    const now = await s.page();
    assert.deepEqual(s.needsOf(now, "reset"), ["late"]);
    assert.match(foundLines(now, s.task(now, "reset")).join(" "), /changed src\/billing\.ts \(billing\)\.$/);
    assert.notEqual(taskActs(now, s.task(now, "reset")).find((a) => a.act === "clear-mark:late-change")!.subject, accept.subject);
    await s.press(now, "reset", "clear-mark:late-change");
    await s.world.housekeeping();
    assert.deepEqual(s.needsOf(await s.page(), "reset"), []);
  } finally {
    await s.world.stop();
  }
});

test("a late turn says what may have been somebody else's, and that there may be more, where that isn't known", async () => {
  const s = await started("late-words", one());
  try {
    const data = await s.page();
    const [b, o] = [
      { path: "src/billing.ts", status: "M", concern: "billing" },
      { path: "src/a.ts", status: "M" },
    ];
    const said = (late: Partial<NonNullable<TeamTaskView["late"]>[number]>) => {
      const of = told(s, data, "reset", {
        needsOwner: ["late-change"],
        found: [],
        late: [{ session: s.world.keyOf("auth"), turn: 1, startedAt: Date.now(), files: null, ...late }],
      });
      return foundLines(of, s.task(of, "reset"))[0]
        .replace(/^Codex · Auth's turn from [^c]*(?=changed)/, "It ")
        .replace(/turn from .*?, someone/, "turn, someone");
    };
    assert.equal(said({ files: [b, o] }), "It changed src/billing.ts (billing) and src/a.ts.");
    assert.equal(said({ files: [b], partly: true }), "It changed src/billing.ts (billing). It wasn't measured in full, so there may be more.");
    assert.equal(
      said({ files: [{ ...b, around: true }, o] }),
      "It changed src/a.ts. Around it, someone changed src/billing.ts (billing). Whether that turn did it isn't known.",
    );
    assert.equal(
      said({ files: [{ ...b, around: true }] }),
      "Around Codex · Auth's turn, someone changed src/billing.ts (billing). Whether that turn did it isn't known.",
    );
    assert.equal(said({ files: [] }), "It changed no file.");
  } finally {
    await s.world.stop();
  }
});

test("a mark that changed since the page showed it isn't cleared, and the engine's words say to look again", async () => {
  const s = await started("mark", one({ ownerOnly: true }));
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    const shown = await s.page();
    assert.match(whyYours(shown, s.task(shown, "reset")).join(" "), /The plan marked it as yours to confirm/);
    const clear = taskActs(shown, s.task(shown, "reset")).find((a) => a.act === "clear-mark:plan")!;
    // Meanwhile the review approves it, and the change assessment finds a deleted file.
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "D" }]);
    await s.review("reset", "approved");
    const answer = await act(clear.action, "");
    assert.ok(!answer.ok && /changed since the page showed it\. Look again/.test(answer.message));
    const now = await s.page();
    assert.equal(s.label(now, "reset"), "Yours to confirm");
    assert.notEqual(taskActs(now, s.task(now, "reset")).find((a) => a.act === "clear-mark:plan")!.subject, clear.subject, "a new mark is a new button");
  } finally {
    await s.world.stop();
  }
});

test("two change requests in a row are the owner's to settle, and the page says its worker isn't told", async () => {
  const s = await started("disagreement", one());
  try {
    const claim = await s.accept("auth", "reset");
    for (let i = 0; i < 2; i++) {
      await s.propose("auth", "reset", claim);
      await s.review("reset", "changes-requested");
    }
    const data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Sent back twice", ["disagreement"]]);
    assert.deepEqual(foundLines(data, s.task(data, "reset")), ["Claude Code · Docs and reviews asked for changes the second time."]);
    await s.press(data, "reset", "clear-mark:disagreement");
    const after = await s.page();
    assert.deepEqual([s.label(after, "reset"), needs(after, null)], ["Changes requested", []]);
    const card = workspace(await s.board(), [], [], s.world.streams.snapshot()).taskById(s.id("reset"));
    assert.equal(planStatus(card), "Changes requested");
    assert.equal(planNeedsOwner(card), false, "earlier requests do not revive the cleared decision");
  } finally {
    await s.world.stop();
  }
});

test("work that no review will complete is the owner's, whatever the reason, and says which", async () => {
  // Nobody is named to review it.
  const nobody = await started("nobody", one({ reviewer: null }));
  try {
    await nobody.propose("auth", "reset", await nobody.accept("auth", "reset"));
    const data = await nobody.page();
    assert.deepEqual([nobody.label(data, "reset"), nobody.needsOf(data, "reset")], ["Yours to confirm", ["confirm"]]);
    assert.deepEqual(whyYours(data, nobody.task(data, "reset")), ["Nobody is named to review it. Confirm it yourself, or name a reviewer."]);
  } finally {
    await nobody.world.stop();
  }
  // Its reviewer has no role to review with, so it never sees the work.
  const roleless = await started("roleless", one(), { reviewer: false });
  try {
    await roleless.propose("auth", "reset", await roleless.accept("auth", "reset"));
    let data = await roleless.page();
    assert.deepEqual(roleless.needsOf(data, "reset"), ["confirm"]);
    assert.match(whyYours(data, roleless.task(data, "reset"))[0], /^Claude Code · Docs and reviews hasn't the role to review here/);
    await roleless.world.claims.designate(roleless.world.project, roleless.world.keyOf("docs"), ROLE.review);
    data = await roleless.page();
    assert.deepEqual([roleless.label(data, "reset"), needs(data, null)], ["In review", []]);
  } finally {
    await roleless.world.stop();
  }
  // A criterion its worker calls not applicable: the rule never completes that, approved or not.
  const partly = await started("partly", one());
  try {
    const at = Date.now();
    await partly.propose("auth", "reset", await partly.accept("auth", "reset"), "not-applicable");
    await partly.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await partly.review("reset", "approved");
    const data = await partly.page();
    assert.deepEqual([partly.label(data, "reset"), partly.needsOf(data, "reset")], ["Yours to confirm", ["confirm"]]);
    assert.match(whyYours(data, partly.task(data, "reset"))[0], /didn't report every criterion as met/);
    // What a confirmation can't do is said in words, and nothing is claimed to have happened.
    const { id: proposal, shown } = data.taskStates![partly.id("reset")].proposal!;
    partly.world.claims.setSettings(partly.world.project, { acceptance: "owner-after-review" });
    partly.world.claims.removeDesignation((await partly.world.call("docs", "list_tasks")).designations[0].id);
    await act({ to: "proposal", proposal, decision: "decline" }, "");
    const late = await act({ to: "proposal", proposal, decision: "confirm", shown }, "");
    assert.ok(!late.ok && /^Not confirmed\./.test(late.message), JSON.stringify(late));
  } finally {
    await partly.world.stop();
  }
});

test("the owner is told to confirm it themselves only where the project's settings let them", async () => {
  const s = await started("advice", one());
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    for (const [acceptance, needs] of [
      ["owner", null],
      ["owner-after-review", "needs-approving-review"],
    ] as const) {
      s.world.claims.setSettings(s.world.project, { acceptance });
      const data = await s.page();
      const { proposal, can } = data.taskStates![s.id("reset")];
      assert.deepEqual([proposal!.confirmNeeds, can.includes("confirm")], [needs, needs === null], "as the engine would answer");
      const cannot = (reason: string, codes: string[]) => codes.map((code) => [reason, code] as const);
      for (const [reason, last] of [
        ["advisory-review", null] as const,
        ["no-reviewer", null] as const,
        ...cannot("reviewer-cannot-review", ["access-revoked", "not-separate", "separation-unknown", "no-tool", "needs-role", "a-later-reason"]),
        ...cannot("rule-cannot-complete", ["reviewer-revoked", "separation"]),
      ]) {
        const seen = told(s, data, "reset", listed(reason, last));
        const task = s.task(seen, "reset");
        const said = whyYours(seen, task).join(" ");
        assert.deepEqual([/onfirm it/.test(said), /ame a(nother)? reviewer/.test(said)], [needs === null, true], `${acceptance}, ${reason}: ${said}`);
        assert.equal(/^Confirming needs an approving review that counts/.test(confirmWaits(seen, task) ?? ""), needs !== null, said);
      }
    }
  } finally {
    await s.world.stop();
  }
});

test("a card never tells the owner to confirm what it says can't be confirmed yet, whatever else it is marked with", async () => {
  // docs/team.md: "No card tells the owner to press what isn't there." The engine's own states, each as the page draws it.
  const pair =
    (more: Parameters<typeof planTask>[2], second: Parameters<typeof planTask>[2] = {}) =>
    (key: (p: Player) => string) => [
      planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs"), ...more }),
      planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs"), ...second }),
    ];
  const tells = /\b(?:then |and |, or |^|\. )confirm (?:it|the work)\b/i;
  const reads = async (s: Awaited<ReturnType<typeof started>>, key: string, confirm: boolean, where: string) => {
    const data = await s.page();
    const task = s.task(data, key);
    assert.equal(data.taskStates![task.id].can.includes("confirm"), confirm, where);
    const said = [...marksOf(data, task).map((r) => markSaid(data, task, r)), ...whyYours(data, task), stoppedAs(data, task)?.says ?? ""].join(" ");
    assert.equal(tells.test(said), confirm, `${where}: ${said}`);
    assert.ok(said.trim(), where);
    const { needs, tasks } = await drawn({ ...data, tasks: [task, ...data.tasks.filter((t) => t !== task)] });
    assert.equal(needs.includes("Confirm it's done"), confirm, where);
    if (!confirm) for (const part of [needs, tasks]) assert.doesNotMatch(part.replace(/<[^>]+>/g, " "), tells, where);
    return { data, task, said };
  };
  const propose = async (s: Awaited<ReturnType<typeof started>>, p: Player, key: string, path: string) => {
    const at = Date.now();
    await s.propose(p, key, await s.accept(p, key));
    await s.world.turn(p, at, "finished", [{ path, status: "M" }]);
    await s.world.housekeeping();
  };
  const during = async (name: string, tasks: ReturnType<typeof pair>, run: (s: Awaited<ReturnType<typeof started>>) => Promise<void>) => {
    const s = await started(name, tasks);
    try {
      await run(s);
    } finally {
      await s.world.stop();
    }
  };
  await during("tells-marked", pair({ ownerOnly: true }), async (marked) => {
    // Marked by the plan and by what a turn changed, where the project's settings want a review first.
    await propose(marked, "auth", "reset", "src/billing/price.ts");
    await reads(marked, "reset", true, "marked");
    marked.world.claims.setSettings(marked.world.project, { acceptance: "owner-after-review" });
    const held = await reads(marked, "reset", false, "marked, with no review yet");
    assert.match(confirmWaits(held.data, held.task)!, /^Confirming needs an approving review/);
    assert.match(held.said, /drop the mark.*Look at what changed.*accept the change/s, "what can be done is still said");
    // Neither does the project's plan.
    const { TaskCard } = await vite.ssrLoadModule("/src/TaskCard.tsx");
    const task = (await marked.board()).tasks.find((t) => t.id === marked.id("reset"))!;
    const card = renderToStaticMarkup(createElement(TaskCard, { task, byId: new Map(), act() {} }));
    assert.match(card, /Confirming needs an approving review/);
    assert.match(card, /haven’t been shown here\. The project’s Team page shows it\. You can still decline here\./);
    marked.world.runs.stop(marked.run.id);
    const ended = await marked.page();
    assert.deepEqual(whyYours(ended, marked.task(ended, "reset")), ["Its run has ended, so nothing completes it by itself. Decide on it in Plan."]);
  });
  await during("tells-unmet", pair({}, { dependencies: ["reset"], reviewer: null }), async (unmet) => {
    // Nobody reviews it, and what it comes after was opened again.
    await propose(unmet, "auth", "reset", "src/reset.ts");
    await unmet.review("reset", "approved");
    await propose(unmet, "mobile", "stay", "src/stay.ts");
    await reads(unmet, "stay", true, "nobody reviews it");
    edited(unmet, "reset", { status: "open" });
    const waits = await reads(unmet, "stay", false, "what it comes after is open again");
    assert.match(confirmWaits(waits.data, waits.task)!, /^It can't be confirmed before “Fix the reset email” is done\./);
    unmet.world.runs.stop(unmet.run.id);
    const over = await unmet.page();
    assert.deepEqual(whyYours(over, unmet.task(over, "stay")), ["Its run has ended, so nothing completes it by itself. Decide on it in Plan."]);
  });
  await during("tells-silent", pair({}), async (silent) => {
    // Its reviewer was asked twice, and ended its turns without a verdict.
    await propose(silent, "auth", "reset", "src/reset.ts");
    silent.world.takes("docs", "queued");
    for (let i = 0; i < 2; i++) {
      await silent.world.wake();
      await silent.world.idle("docs");
    }
    await reads(silent, "reset", true, "not reviewed");
    silent.world.claims.setSettings(silent.world.project, { acceptance: "owner-after-review" });
    const { said } = await reads(silent, "reset", false, "not reviewed, where a review is needed");
    assert.match(said, /Ask it in its own conversation, or name another reviewer\./);
  });
});

test("a task that is done asks nothing of the owner for a mark its completion settled", async () => {
  const s = await started("settled-mark", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs"), ownerOnly: true }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs") }),
  ]);
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.press(await s.page(), "reset", "confirm");
    const data = await s.page();
    const task = s.task(data, "reset");
    assert.deepEqual([task.column, data.taskStates![task.id].needsOwner], ["done", ["plan"]]);
    const { tasks } = await drawn(data);
    assert.doesNotMatch(tasks, /Yours to decide|Confirm it|its review can then complete it/);
    assert.deepEqual(
      taskActs(data, task).map((a) => a.act),
      [],
    );
    // Opened again, it is the owner's to confirm as before.
    edited(s, "reset", { status: "open" });
    const again = await s.page();
    assert.deepEqual(marksOf(again, s.task(again, "reset")), ["plan"]);
  } finally {
    await s.world.stop();
  }
});

test("dropping the mark of a task nobody is named to review isn't said to leave it to its review", async () => {
  const s = await started("mark-no-reviewer", one({ ownerOnly: true, reviewer: null }));
  try {
    const left = async () => {
      const data = await s.page();
      return taskActs(data, s.task(data, "reset")).find((a) => a.act === "clear-mark:plan")?.leaves;
    };
    assert.equal(await left(), "a review can then complete it, once you name a reviewer.");
    assert.match((await drawn(await s.page())).tasks, /Reviewer: nobody named.*once you name a reviewer/s);
    s.world.runs.setReviewer(s.id("reset"), s.world.keyOf("docs"));
    assert.equal(await left(), "its review can then complete it.");
  } finally {
    await s.world.stop();
  }
});

test("a reviewer who gave a verdict isn't said to have given none, by any criterion of the task", async () => {
  const s = await started("silent-criterion", one());
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    const rubric = async () => {
      const data = await s.page();
      const task = s.task(data, "reset");
      return task.criteria.map((c) => criterionClaims(c, reviewSilent(data, task)).reviewer);
    };
    assert.deepEqual(await rubric(), ["no verdict yet", "no verdict yet"]);
    await s.review("reset", "changes-requested");
    assert.deepEqual(await rubric(), ["not met", "nothing said of it"]);
    assert.doesNotMatch((await drawn(await s.page())).tasks, /no verdict yet/);
  } finally {
    await s.world.stop();
  }
});

/** Finds a button by its words in what a component draws, and gives what pressing it as it was drawn then does. */
function pressing(node: unknown, words: string): (() => unknown) | null {
  if (Array.isArray(node)) return node.map((n) => pressing(n, words)).find(Boolean) ?? null;
  type Pressed = { children?: unknown; onClick?: () => unknown; disabled?: boolean; act?: () => unknown; off?: boolean };
  const props = (node as { props?: Pressed } | null)?.props;
  if (!props) return null;
  const press = props.onClick ?? props.act;
  if (press && props.children === words) return props.disabled || props.off ? null : press;
  return pressing(props.children, words);
}

test("a confirmation is for what was shown wherever it is pressed: the Team page, the board's card and the Plan form each send what they showed, and what came in between isn't confirmed over", async () => {
  // docs/team.md: "**A confirmation is for what was shown, too, from wherever it is sent.**"
  const { TaskCard } = await vite.ssrLoadModule("/src/TaskCard.tsx");
  type World = Awaited<ReturnType<typeof started>>;
  const PLACES = ["the Team page", "the board's card", "the Plan form"] as const;
  /** What each place would send, by what it shows now: pressing it says why nothing was confirmed, or null. */
  const shownIn = async (s: World): Promise<Record<(typeof PLACES)[number], (() => Promise<string | null>) | null>> => {
    const [data, { tasks }] = [await s.page(), await s.board()];
    const onBoard = tasks.find((t) => t.id === s.id("reset"))!;
    const onPage = taskActs(data, s.task(data, "reset")).find((a) => a.act === "confirm");
    let sent: Promise<{ result: { state: string; reason?: string } }> | null = null;
    const card = pressing(TaskCard({ task: onBoard, byId: new Map(), act: (run: () => typeof sent) => void (sent = run()) }), "Confirm done");
    const forms = new TaskForms({ add: api.importTasks, update: api.updateTask, board: s.board, grouping: () => null, place: async () => null });
    forms.observe(tasks);
    forms.openFor("edit", onBoard);
    forms.change({ status: "done", evidence: [{ label: "tests", ref: "npm test" }] });
    // The form as it is drawn now. Its Save is pressed later as this drawing has it.
    let answered = (_: string | null) => {};
    const refresh = () => answered(forms.get().form?.message ?? null);
    const save = pressing(TaskFormBody({ forms, state: forms.get(), projects: [], places: [], grouping: null, refresh, close() {} }), "Save changes");
    return {
      "the Team page":
        onPage === undefined
          ? null
          : async () => {
              const answer = await act(onPage.action, "");
              return answer.ok ? null : answer.message;
            },
      "the board's card":
        card &&
        (async () => {
          card();
          return notApplied((await sent!).result);
        }),
      "the Plan form":
        save &&
        (async () => {
          // A board read that arrives before the press reaches the form's state, and not what it drew. One that shows
          // the task at another revision holds the form back unsent, so that one is left to the engine here.
          const read = (await s.board()).tasks;
          if (read.find((t) => t.id === onBoard.id)?.revision === onBoard.revision) forms.observe(read);
          const said = new Promise<string | null>((done) => (answered = done));
          save();
          return said;
        }),
    };
  };
  const { TaskFormBody } = await vite.ssrLoadModule("/src/TaskForms.tsx");
  const drawnWith = (tasks: Board["tasks"], now: Board["tasks"][number]) => {
    const forms = new TaskForms({
      add: api.importTasks,
      update: api.updateTask,
      board: async () => ({ tasks }),
      grouping: () => null,
      place: async () => null,
    });
    forms.observe(tasks);
    forms.openFor("edit", now);
    forms.change({ status: "done", evidence: [{ label: "tests", ref: "npm test" }] });
    const form = { forms, state: forms.get(), projects: [], places: [], grouping: null, refresh() {}, close() {} };
    return {
      "the board's card": renderToStaticMarkup(createElement(TaskCard, { task: now, byId: new Map(), act() {} })),
      "the Plan form": renderToStaticMarkup(createElement(TaskFormBody, form)),
    };
  };
  const reviews = async (s: World, by: Player, verdict: "approved" | "changes-requested") => {
    const proposal = (await s.board()).tasks.find((t) => t.id === s.id("reset"))!.proposal!.id;
    const designation = (await s.world.call(by, "list_tasks")).designations[0].id;
    const { review } = await s.world.call(by, "review_task", { designation, proposal });
    const findings = verdict === "approved" ? [] : [{ blocking: true, criterion: 0, text: "It fails for an old account." }];
    await s.world.call(by, "review_task", { review, verdict, findings, summary: "Looked." });
  };
  const between: Record<string, { first?: (s: World) => unknown; next: ((s: World, claim: string) => unknown) | null; not?: string[] }> = {
    nothing: { next: null },
    "a review that asks for changes": { next: (s) => reviews(s, "docs", "changes-requested") },
    "a second verdict": { first: (s) => reviews(s, "docs", "approved"), next: (s) => reviews(s, "mobile", "changes-requested") },
    "its mark cleared elsewhere": {
      next: async (s) => s.world.claims.clearMark(s.id("reset"), (await s.page()).taskStates![s.id("reset")].mark, "plan"),
      not: ["Team off"],
    },
    // Once the run has ended nothing more is looked at.
    "a late turn": {
      next: (s) => s.world.turn("auth", Date.now(), "finished", [{ path: "src/billing/price.ts", status: "M" }]),
      not: ["the run ended", "Team off"],
    },
    "a new proposal": { next: (s, claim) => s.propose("auth", "reset", claim) },
    "an edit": {
      next: async (s) => {
        const { input, revision } = ownerRecord((await s.board()).tasks.find((t) => t.id === s.id("reset")))!;
        await api.updateTask({ ...input, objective: "Another one." }, revision);
      },
    },
  };
  let turn = 0;
  for (const state of ["the run going on", "the run ended", "Team off"])
    for (const [what, { first, next, not }] of Object.entries(between)) {
      if (not?.includes(state)) continue;
      for (const place of next && what !== "a late turn" ? [PLACES[turn++ % 3]] : PLACES) {
        const at = `${state}, ${what}, ${place}`;
        const s = await started(`shown-${turn}-${PLACES.indexOf(place)}-${state.replaceAll(" ", "-")}`, one({ ownerOnly: true, reviewer: null }));
        try {
          await s.world.claims.designate(s.world.project, s.world.keyOf("mobile"), ROLE.review);
          const began = Date.now();
          const claim = await s.accept("auth", "reset");
          await s.propose("auth", "reset", claim);
          await s.world.turn("auth", began, "finished", [{ path: "src/reset.ts", status: "M" }]);
          if (state === "the run ended") s.world.runs.stop(s.run.id);
          else if (state === "Team off") s.world.claims.setSettings(s.world.project, { team: "off" });
          await first?.(s);
          await s.world.settled();
          const status = () => s.world.state.task(s.id("reset"))!.status;
          const before = await shownIn(s);
          assert.ok(before["the board's card"] && (before["the Team page"] || state !== "the run going on"), at);
          if (next) {
            await next(s, claim);
            for (const [where, press] of Object.entries(before)) {
              if (!press) continue;
              const said = await press();
              assert.equal(status(), "open", `${at}: pressed on ${where} as it was before`);
              assert.match(said ?? "", /changed since|settled already|proposal (stale|superseded)/, `${at}: ${where} says why`);
            }
            if (what === "an edit") continue;
          }
          // What each verdict said, and why the run left it to the owner, stand on the card and in the form alike.
          const { tasks } = await s.board();
          const now = tasks.find((t) => t.id === s.id("reset"))!;
          for (const [where, html] of Object.entries(drawnWith(tasks, now))) {
            assert.equal(html.includes("It fails for an old account."), /review|verdict/.test(what), `${at}: ${where}`);
            if (now.proposal!.onTeamPage) assert.match(html, /Its run found something about it that you haven’t been shown here/, `${at}: ${where}`);
            else assert.equal(/left this to you, because the plan marked it as yours/.test(html), !what.startsWith("its mark"), `${at}: ${where}`);
          }
          const after = (await shownIn(s))[place] ?? (await shownIn(s))["the Plan form"]!;
          const said = await after();
          assert.deepEqual([said, status()], [null, "done"], `${at}: once it is shown`);
        } finally {
          await s.world.stop();
        }
      }
    }
});

test("a press begun on the board's card or the Plan form before a verdict arrived isn't taken after it", async () => {
  // docs/team.md: "A press begun on one isn't taken once a board read drew another under it". Space goes down on Save
  // changes, a request for changes arrives and the form is drawn again, and Space comes up on the new handler.
  const { TaskCard } = await vite.ssrLoadModule("/src/TaskCard.tsx");
  const { TaskFormBody } = await vite.ssrLoadModule("/src/TaskForms.tsx");
  const subjectOf = (node: unknown, words: string): string | undefined => {
    if (Array.isArray(node)) return node.map((n) => subjectOf(n, words)).find((s) => s !== undefined);
    const props = (node as { props?: { children?: unknown; subject?: string } } | null)?.props;
    if (!props) return undefined;
    return props.children === words ? (props.subject ?? "") : subjectOf(props.children, words);
  };
  const s = await started("press-subject", one({ ownerOnly: true }));
  try {
    const began = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", began, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.world.settled();
    const drawn = async () => {
      const { tasks } = await s.board();
      const now = tasks.find((t) => t.id === s.id("reset"))!;
      const forms = new TaskForms({ add: api.importTasks, update: api.updateTask, board: s.board, grouping: () => null, place: async () => null });
      forms.observe(tasks);
      forms.openFor("edit", now);
      forms.change({ status: "done", evidence: [{ label: "tests", ref: "npm test" }] });
      const card = TaskCard({ task: now, byId: new Map(), act() {} });
      const form = TaskFormBody({ forms, state: forms.get(), projects: [], places: [], grouping: null, refresh() {}, close() {} });
      return {
        card,
        form,
        shown: now.proposal!.shown!,
        "Confirm done": subjectOf(card, "Confirm done"),
        Decline: subjectOf(card, "Decline"),
        "Save changes": subjectOf(form, "Save changes"),
      };
    };
    const before = await drawn();
    // Whatever else comes to settle a proposal from here names what it settles: each button beside Confirm done, and
    // each main button of the form.
    type Drawn = { children?: unknown; className?: string; onClick?: unknown; act?: unknown; subject?: string; primary?: boolean };
    const pressable = (node: unknown, inside = false): Array<{ subject?: string; primary?: boolean; inside: boolean }> => {
      if (Array.isArray(node)) return node.flatMap((n) => pressable(n, inside));
      const props = (node as { props?: Drawn } | null)?.props;
      if (!props) return [];
      const here = inside || (props.className === "board-actions" && subjectOf(node, "Confirm done") !== undefined);
      return [...(props.onClick || props.act ? [{ subject: props.subject, primary: props.primary, inside: here }] : []), ...pressable(props.children, here)];
    };
    const settling = [...pressable(before.card).filter((b) => b.inside), ...pressable(before.form).filter((b) => b.primary)];
    assert.equal(settling.length, 3);
    for (const button of settling) assert.ok(button.subject, "a button that settles a proposal names what it settles");
    await s.review("reset", "changes-requested");
    const after = await drawn();
    assert.notEqual(before.shown, after.shown);
    assert.ok(before.Decline, "declining names its proposal");
    for (const control of ["Confirm done", "Save changes"] as const) {
      assert.ok(before[control]!.includes(before.shown) && after[control]!.includes(after.shown), `${control} names what it settles`);
      for (const [down, up] of [
        [
          { type: "key", repeat: false },
          { type: "click", detail: 0 },
        ],
        [{ type: "pointer" }, { type: "click", detail: 1 }],
      ] as const) {
        const { press } = pressStep(null, down, before[control]!);
        assert.equal(pressStep(press, up, after[control]!).acts, false, `${control}: begun before the verdict, ended after it`);
        assert.equal(pressStep(press, up, before[control]!).acts, true, `${control}: nothing came in between`);
      }
    }
    assert.equal(s.world.state.task(s.id("reset"))!.status, "open");
  } finally {
    await s.world.stop();
  }
});

test("while its worker is in a turn, the page and the board say whose turn the confirmation waits for", async () => {
  const s = await started("in-turn", one({ ownerOnly: true }));
  try {
    const at = Date.now();
    const claim = await s.accept("auth", "reset");
    await s.world.turn("auth", at, null);
    await s.propose("auth", "reset", claim);
    const data = await s.page();
    const [work, onBoard] = [data.taskStates![s.id("reset")], (await s.board()).tasks.find((t) => t.id === s.id("reset"))!];
    assert.deepEqual([work.proposal!.confirmNeeds, work.can.includes("confirm"), work.can.includes("decline")], ["changes-unread", false, true]);
    const said = "Confirming needs Codex · Auth’s turn to end: it may still be changing files. You can still decline.";
    assert.equal(confirmWaits(data, s.task(data, "reset")), said);
    assert.ok((await drawn(data)).needs.includes(said));
    const { TaskCard } = await vite.ssrLoadModule("/src/TaskCard.tsx");
    const card = renderToStaticMarkup(createElement(TaskCard, { task: onBoard, byId: new Map(), act() {} }));
    assert.ok(card.includes(`Confirming needs ${s.world.keyOf("auth")}’s turn to end: it may still be changing files.`), card);
    const measured = told(s, data, "reset", { proposal: { ...work.proposal!, openTurn: { session: s.world.keyOf("auth"), ended: true } } });
    assert.match(confirmWaits(measured, s.task(measured, "reset"))!, /^Confirming needs what Codex · Auth’s last turn changed to be measured\./);
  } finally {
    await s.world.stop();
  }
});

test("once its run has ended the board confirms a task without a look, and says beside that what the run had found and nobody settled", async () => {
  // docs/team.md: "What the run had found by then and the owner never settled is said beside that confirmation, with each file (`runFound`)."
  const { TaskCard } = await vite.ssrLoadModule("/src/TaskCard.tsx");
  for (const reason of CLEARABLE_REASONS)
    assert.match(
      foundByRun({ ended: true, needsOwner: [reason], found: [] }).why,
      /^Its run has ended\. Before that it left this to you, because [a-z ']+\. Look/,
      reason,
    );
  for (const [ends, files] of [
    ["stopped", 1],
    ["stopped", 12],
    ["Team off", 1],
    ["stopped, and nothing found", 0],
    ["stopped, and accepted since", 1],
  ] as const) {
    const s = await started(`ended-${files}-${ends.replaceAll(/\W+/g, "-")}`, one());
    try {
      const at = Date.now();
      await s.propose("auth", "reset", await s.accept("auth", "reset"));
      const changed = [{ path: "src/reset.ts", status: "M" }, ...Array.from({ length: files }, (_, i) => ({ path: `src/billing/price${i}.ts`, status: "M" }))];
      await s.world.turn("auth", at, "finished", changed);
      if (ends === "Team off") s.world.claims.setSettings(s.world.project, { team: "off" });
      else s.world.runs.stop(s.run.id);
      await s.world.settled();
      const work = (await s.page()).taskStates![s.id("reset")];
      if (ends.endsWith("accepted since")) s.world.claims.clearMark(s.id("reset"), work.mark, "sensitive-change");
      const task = (await s.board()).tasks.find((t) => t.id === s.id("reset"))!;
      const card = renderToStaticMarkup(createElement(TaskCard, { task, byId: new Map(), act() {} }));
      assert.match(card, /<button type="button" class="ui-button ui-button--sm">Confirm done<\/button>/, ends);
      const says = files > 0 && !ends.endsWith("accepted since");
      assert.equal(
        /Its run has ended\. Before that it left this to you, because a turn changed files that always need you\./.test(card),
        says,
        `${ends}: ${card}`,
      );
      for (let i = 0; i < files; i++) assert.equal(card.includes(`src/billing/price${i}.ts (billing)`), says, `${ends}: each file`);
      assert.equal((await api.decideProposal(task.proposal!.id, "confirm")).result.reason, "not-shown", ends);
      assert.equal((await api.decideProposal(task.proposal!.id, "confirm", task.proposal!.shown)).result.state, "confirmed", ends);
    } finally {
      await s.world.stop();
    }
  }
});

test("work whose reviewer asked for changes in a review that is advice only says so where the owner would confirm it", async () => {
  // docs/team.md: "A confirmation is for what was shown, too. `proposal.shown` names the proposal, the mark with all it says, and the verdicts on it."
  for (const verdict of ["changes-requested", "approved"] as const) {
    const s = await started(`advice-${verdict}`, (key) => [planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("mobile") })], {
      reviewer: false,
    });
    try {
      const at = Date.now();
      await s.world.claims.designate(s.world.project, s.world.keyOf("mobile"), ROLE.review);
      await s.propose("auth", "reset", await s.accept("auth", "reset"));
      await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
      const designation = (await s.world.call("mobile", "list_tasks")).designations[0].id;
      const { review } = await s.world.call("mobile", "review_task", { designation, proposal: (await s.page()).taskStates![s.id("reset")].proposal!.id });
      const findings = verdict === "approved" ? [] : [{ blocking: true, text: "It logs the password." }];
      await s.world.call("mobile", "review_task", { review, verdict, findings, summary: "Looked." });
      const data = await s.page();
      assert.deepEqual([s.label(data, "reset"), data.taskStates![s.id("reset")].listed?.reason], ["Yours to confirm", "advisory-review"]);
      const said =
        verdict === "approved"
          ? "Codex · Mobile approved it. That is advice only here."
          : "Codex · Mobile asked for changes. That is advice only here, and what it found is in the conversation.";
      const { needs: card, tasks, conversation: updates } = await drawn(data);
      for (const [where, html] of Object.entries({ card, tasks })) {
        assert.match(html, /Confirm it's done/, where);
        assert.ok(html.includes(said), `${where}: ${html}`);
      }
      if (verdict === "approved") continue;
      // What it found is there, with the session that found it and what Agent Connector recorded.
      assert.match(updates, /Codex · Mobile.*Changes requested.*It logs the password\./);
      // The owner lets such reviews count: one given before that stays advice, and the page says so. Nor is it said of
      // work that waits no more.
      s.world.claims.setSettings(s.world.project, { reviewTrust: "routing" });
      const later = await s.page();
      assert.deepEqual(
        [s.label(later, "reset"), advised(later, s.task(later, "reset"))],
        [
          "Yours to confirm",
          ["Codex · Mobile asked for changes. That was advice when it was given, and it stays advice, and what it found is in the conversation."],
        ],
      );
      s.world.claims.setSettings(s.world.project, { reviewTrust: "corroborated" });
      await s.press(await s.page(), "reset", "decline");
      const declined = await s.page();
      assert.deepEqual([s.label(declined, "reset"), advised(declined, s.task(declined, "reset"))], ["May be working", []]);
    } finally {
      await s.world.stop();
    }
  }
});

test("with Team on, the review settings say that a review they count completes a run's task by itself, as it then does", async () => {
  // docs/working-state-teams.md, D8b: such a verdict counts "only through explicit project-level opt-in by the owner".
  const s = await started("trusted", (key) => [planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("mobile") })], { reviewer: false });
  try {
    const at = Date.now();
    const { project } = s.world;
    await s.world.claims.designate(project, s.world.keyOf("mobile"), ROLE.review);
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    const designation = (await s.world.call("mobile", "list_tasks")).designations[0].id;
    const { review } = await s.world.call("mobile", "review_task", { designation, proposal: (await s.page()).taskStates![s.id("reset")].proposal!.id });
    await s.world.call("mobile", "review_task", { review, verdict: "approved", findings: [], summary: "Looked." });
    const data = await s.page();
    assert.deepEqual([s.label(data, "reset"), data.taskStates![s.id("reset")].listed?.reason], ["Yours to confirm", "advisory-review"]);
    assert.match((await drawn(data)).tasks, /Reviewer: no verdict that counts/, "it was given, and doesn't count here");

    const { reviewConsequences } = await vite.ssrLoadModule("/src/BoardReviews.tsx");
    const settings = (await s.board()).projects.find((p) => p.project === project)!;
    const says = (change: object) => Object.values(reviewConsequences({ ...settings, ...change }.team !== "off")).join(" ");
    assert.equal(settings.acceptance, "owner");
    // Before the owner lets such reviews count, whatever a proposal outside a run needs.
    for (const acceptance of ["owner", "owner-after-review"]) {
      const on = says({ acceptance });
      assert.doesNotMatch(on, /only you confirm, you can|used when done needs/, acceptance);
      assert.match(on, /Outside a team run, only you confirm/, acceptance);
      assert.match(
        on,
        /In a team run, an approving review that counts completes a task by itself, unless something about the task needs you\. Only reviews given after you choose a level count from it there: one given before stays advice\./,
        acceptance,
      );
    }
    // With Team off they say what they always did.
    const off = says({ team: "off" });
    assert.match(off, /Only you confirm/);
    assert.match(off, /completion requires an approving review/);
    assert.doesNotMatch(off, /team run/);

    // The owner lets such reviews count. The one given before that completes nothing; the same reviewer's next does.
    s.world.claims.setSettings(project, { reviewTrust: "routing" });
    await s.world.housekeeping();
    const before = await s.page();
    assert.deepEqual(
      [s.label(before, "reset"), advised(before, s.task(before, "reset"))],
      ["Yours to confirm", ["Codex · Mobile approved it. That was advice when it was given, and it stays advice."]],
    );
    const again = await s.world.call("mobile", "review_task", { designation, proposal: before.taskStates![s.id("reset")].proposal!.id });
    await s.world.call("mobile", "review_task", { review: again.review, verdict: "approved", findings: [], summary: "Looked again." });
    await s.world.housekeeping();
    assert.equal(s.label(await s.page(), "reset"), "Done, after its review");
  } finally {
    await s.world.stop();
  }
});

test("a turn recorded after its task was completed is shown with what it changed, and accepting it settles it", async () => {
  const s = await started("late", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs") }),
  ]);
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    assert.equal(s.label(await s.page(), "reset"), "Done, after its review");
    await s.world.turn("auth", at + 1, "finished", [{ path: "src/other.ts", status: "M" }]);
    await s.world.housekeeping();
    let data = await s.page();
    assert.deepEqual(s.needsOf(data, "reset"), ["late"]);
    assert.match(foundLines(data, s.task(data, "reset")).join(" "), /^Codex · Auth's turn from .* changed src\/other\.ts\.$/);
    await s.press(data, "reset", "clear-mark:late-change");
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Done, after its review", []]);
  } finally {
    await s.world.stop();
  }
});

test("a task nobody is named for is listed when nobody takes it, and one the owner edited is only theirs to approve", async () => {
  const s = await started("stalled", (key) => [
    planTask("reset", "Fix the reset email", { reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs") }),
  ]);
  try {
    await s.world.housekeeping();
    let data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Nobody is acting on it", ["stopped"]]);
    const note = async (key: string) => planStatus(workspace(await s.board(), [], [], s.world.streams.snapshot()).taskById(s.id(key)));
    assert.equal(await note("reset"), "Nobody is acting on it");
    // It names nobody, so there is no offer to make again: the page offers naming a session instead.
    assert.deepEqual(
      taskActs(data, s.task(data, "reset")).map((a) => a.act),
      [],
    );
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...stored } = s.world.state.task(s.id("stay"))!;
    s.world.state.update({ ...stored, title: "Keep people signed in, always" }, revision);
    // The engine lists it for the edit at once, and later as stalled for the same: it is one thing to the owner.
    for (const listed of [
      ["task-edited", null],
      ["stalled", "task-edited"],
    ]) {
      data = await s.page();
      const now = data.taskStates![s.id("stay")].listed;
      assert.deepEqual([now?.reason, now?.last], listed);
      assert.equal(await note("stay"), "Changed after Team approval");
      assert.deepEqual([s.label(data, "stay"), s.needsOf(data, "stay")], ["Changed after approval", ["changed"]], "one card for one thing");
      await s.world.housekeeping();
    }
    assert.deepEqual(await s.press(data, "stay", "approve-task"), [
      posted(RUNS, { action: "approve-task", task: s.id("stay"), revision: s.world.state.task(s.id("stay"))!.revision }),
    ]);
    // The engine offers a task once, and the edit ended that offer: offering it again is the owner's.
    data = await s.page();
    assert.deepEqual([s.label(data, "stay"), s.needsOf(data, "stay")], ["Offer ended", ["stopped"]]);
    await s.press(data, "stay", "offer-again");
    assert.equal(s.label(await s.page(), "stay"), "Offered");
  } finally {
    await s.world.stop();
  }
});

test("a leader that can't be told what is listed for the owner: the task's card says so and why, and no wake-up of it is the owner's to look after", async () => {
  const s = await started("untold", one());
  const untold =
    /Its leader can't be told: Agent Connector knows that session by its session id only, and shows such a session no more of a task than any other\. It is told if its identity is confirmed while this still waits\./;
  try {
    s.world.trust("lead", "routing");
    await s.world.call("lead", "list_tasks", {});
    const claim = await s.accept("auth", "reset");
    assert.equal(leaderUntold(await s.page(), s.task(await s.page(), "reset")), null, "nothing is listed yet");
    await s.world.call("auth", "release_task", { claim, reason: "Not now." });
    await s.world.wake();
    const data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Given back", ["stopped"]]);
    const parts = await drawn(data);
    assert.match(parts.needs, untold);
    assert.match(parts.tasks, untold);
    assert.equal(wakeRows(data).find((r) => r.label === "Claude Code · Lead the login work")?.value, "Its leader can't be told now");
    const later = { ...data, at: data.at + 3_600_000 };
    assert.equal(leaderState(later).state, "ready", "its card doesn't ask the owner to look at its session for that");
    assert.deepEqual(
      needs(later, null).filter((n) => n.kind === "wake"),
      [],
    );
    // Identified, it is told: nothing on the page says otherwise any more.
    s.world.trust("lead", "corroborated");
    await s.world.call("lead", "list_tasks", {});
    await s.world.wake();
    const after = await s.page();
    assert.deepEqual([s.needsOf(after, "reset"), leaderUntold(after, s.task(after, "reset"))], [["stopped"], null]);
    assert.doesNotMatch((await drawn(after)).needs, /can't be told/);
    assert.equal(
      wakeRows(after).some((r) => r.value === "Its leader can't be told now"),
      false,
    );
  } finally {
    await s.world.stop();
  }
});

test("wake-ups on the engine's answers: what waits and why, who each unsent event is for, and an uncertain one the owner dismisses", async () => {
  const s = await started("wakes", one());
  const rows = async () => wakeRows(await s.page()).map((r) => [r.label, r.value]);
  try {
    // Before a pass, each event is listed with the session it is for.
    assert.deepEqual(await rows(), [
      ["Claude Code · Lead the login work", "Not sent yet"],
      ["Codex · Auth", "Not sent yet"],
    ]);
    s.world.inTurn("auth", true);
    await s.world.wake();
    let data = await s.page();
    assert.deepEqual(wakeRows(data).find((r) => r.label === "Codex · Auth")?.value, "Its session is in a turn");
    assert.match(wakeRows(data).find((r) => r.label === "Codex · Auth")!.note, /about a task offered/);
    s.world.inTurn("auth", false);
    s.world.takes("auth", "uncertain");
    await s.world.wake();
    data = await s.page();
    const uncertain = needs(data, null).find((n) => n.kind === "wake");
    assert.ok(uncertain?.kind === "wake");
    assert.match(turnsCounted(data), /so does each wake-up/);
    assert.equal(data.run!.turnsUsed, 1, "its turn stays counted");
    s.sent.length = 0;
    assert.deepEqual(await act({ to: "wakes", change: { action: "dismiss", wake: uncertain.wake } }, ""), { ok: true });
    assert.deepEqual(s.sent, [posted("/api/v1/working-state/wakes", { action: "dismiss", wake: uncertain.wake })]);
    data = await s.page();
    assert.ok(!needs(data, null).some((n) => n.kind === "wake"), "a dismissed one is settled");
    assert.deepEqual(wakeRows(data).find((r) => r.label === "Codex · Auth")?.value, "Not sent yet", "what still stands of it waits again, as its button says");
    const twice = await act({ to: "wakes", change: { action: "dismiss", wake: uncertain.wake } }, "");
    assert.ok(!twice.ok && /Only an uncertain wake-up can be dismissed/.test(twice.message));
  } finally {
    await s.world.stop();
  }
});

test("a session that ends its turns without doing its part is asked once more, and then the task is the owner's, with who stopped at what", async () => {
  const s = await started("stopped", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs") }),
  ]);
  const twice = async (p: Player, task: string) => {
    await s.world.idle(p);
    assert.deepEqual(s.needsOf(await s.page(), task), [], `${p} is asked once more first`);
    await s.world.idle(p);
  };
  try {
    // An offer nobody answers.
    await twice("mobile", "stay");
    let data = await s.page();
    assert.deepEqual([s.label(data, "stay"), s.needsOf(data, "stay")], ["Offer not answered", ["stopped"]]);
    assert.deepEqual(stoppedAs(data, s.task(data, "stay"))?.talk, s.world.keyOf("mobile"));
    // It answers after all: nothing is the owner's any more.
    const stay = await s.accept("mobile", "stay");
    assert.deepEqual(s.needsOf(await s.page(), "stay"), []);

    // Work begun and left.
    await twice("mobile", "stay");
    data = await s.page();
    assert.deepEqual([s.label(data, "stay"), s.needsOf(data, "stay")], ["Stopped before it was done", ["stopped"]]);
    assert.ok(!taskActs(data, s.task(data, "stay")).some((a) => a.act === "offer-again"), "it is still held");
    assert.deepEqual(await s.press(data, "stay", "end-claim"), [posted("/api/v1/working-state/claims", { action: "revoke", claim: stay })]);
    assert.equal(s.label(await s.page(), "stay"), "Claim ended");

    // A review nobody gives.
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await twice("docs", "reset");
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Not reviewed", ["stopped"]]);
    const stopped = stoppedAs(data, s.task(data, "reset"));
    assert.deepEqual([stopped?.talk, stopped?.settles], [s.world.keyOf("docs"), ["confirm"]]);
    await s.review("reset", "changes-requested");
    assert.equal(s.label(await s.page(), "reset"), "Changes requested");
    await s.world.idle("auth");
    await s.world.idle("auth");
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Changes not made", ["stopped"]]);
  } finally {
    await s.world.stop();
  }
});

test("a leader that ends its turns without a plan is the owner's to see, in place of the notice that says it is asked", async () => {
  const s = await started("no-plan", one());
  try {
    s.world.runs.stop(s.run.id);
    const run = s.world.runs.start(s.world.project, { goal: "Another goal.", leader: s.leader });
    await s.world.idle("lead");
    let data = await s.page();
    assert.deepEqual([needs(data, null), notices(data).map((n) => n.id)], [[], ["needs-plan"]], "asked once more first");
    await s.world.idle("lead");
    data = await s.page();
    assert.deepEqual(data.planStalled?.session, s.world.keyOf("lead"));
    assert.deepEqual([needs(data, null).map((n) => n.kind), notices(data)], [["plan-stalled"], []]);
    await s.world.propose("lead", { workstream: { create: { name: "More fixes", purpose: "" } }, tasks: [planTask("more", "Do more")] });
    data = await s.page();
    assert.deepEqual([data.run?.id, data.planStalled, needs(data, null).map((n) => n.kind)], [run.id, null, ["plan"]]);
  } finally {
    await s.world.stop();
  }
});

test("an uncertain wake-up of a run that ended stays the owner's until they dismiss it, whoever the next run is for", async () => {
  const s = await started("earlier", one());
  const uncertain = (data: TeamPageData) => needs(data, null).filter((n) => n.kind === "wake");
  const again = async (goal: string, agent: Player) => {
    s.world.runs.stop(s.world.runs.list(s.world.project).find((r) => r.state !== "ended")!.id);
    const run = s.world.runs.start(s.world.project, { goal, leader: s.leader });
    await s.world.propose("lead", {
      workstream: { create: { name: goal, purpose: "" } },
      tasks: [planTask("next", "Do the next thing", { agent: s.world.keyOf(agent), reviewer: s.world.keyOf("docs") })],
    });
    const plan = s.world.plans.waitingFor(run.id)!;
    await s.world.claims.readWaiting(s.world.plans.named(plan.id));
    s.world.plans.approve(plan.id, plan.revision);
    await s.world.settled();
    await s.world.wake();
  };
  try {
    s.world.takes("auth", "uncertain");
    await s.world.wake();
    const [wake] = uncertain(await s.page());
    assert.ok(wake?.kind === "wake");
    s.world.takes("auth", "queued");
    const still = [{ ...wake, workstream: null }];
    const shown = async () => {
      const data = await s.page();
      const [card] = [...(await drawn(data)).needs.matchAll(/A wake-up may not have arrived.*?Dismiss[^<]*</g)];
      return [uncertain(data), card?.[0]] as const;
    };
    // Its own run has ended, and is still the one shown.
    s.world.runs.stop(s.run.id);
    assert.deepEqual((await shown())[0], [wake]);
    s.world.runs.start(s.world.project, { goal: "Nothing yet.", leader: s.leader });
    assert.deepEqual((await shown())[0], still, "before the next run has a plan");
    // The next run needs others, and so does the one after it, which has ended as well: it is asked about all the same.
    await again("Other work", "mobile");
    const [asked, card] = await shown();
    assert.deepEqual(asked, still);
    assert.match(card!, /Earlier run .* To Codex · Auth, about a task offered.* later wake-ups to it wait\..*Dismiss it</);
    s.world.runs.stop(s.world.runs.list(s.world.project).find((r) => r.state !== "ended")!.id);
    assert.deepEqual((await shown())[0], still, "with no run open");
    s.world.runs.start(s.world.project, { goal: "Again.", leader: s.leader });
    await again("More work", "auth");
    const row = async () => wakeRows(await s.page()).find((r) => r.label === "Codex · Auth")?.value;
    assert.equal(await row(), "An earlier wake-up to this session hasn't settled");
    const data = await s.page();
    assert.deepEqual([uncertain(data), data.wakes!.some((w) => w.id === wake.wake)], [[wake].map((n) => ({ ...n, workstream: null })), false]);
    assert.deepEqual(await act({ to: "wakes", change: { action: "dismiss", wake: wake.wake } }, ""), { ok: true });
    await s.world.wake();
    assert.deepEqual([uncertain(await s.page()), await row()], [[], "Sent, not read yet"]);
  } finally {
    await s.world.stop();
  }
});

test("an uncertain wake-up is under Needs you however many newer ones there are, of this run or of an earlier one", async () => {
  const s = await started("wake-many", one());
  try {
    s.world.takes("auth", "uncertain");
    await s.world.wake();
    const old = await s.answers();
    const wake = old.wakes!.wakes.find((w) => w.state === "uncertain")!;
    // The engine lists whatever is outstanding whatever its age, and the newest finished ones beside it.
    const newer = Array.from({ length: 100 }, (_, i) => ({
      ...wake,
      id: `newer-${i}`,
      state: "answered" as const,
      createdAt: wake.createdAt + 1 + i,
      settledAt: wake.createdAt + 2 + i,
    }));
    const uncertain = (data: TeamPageData) => needs(data, null).flatMap((n) => (n.kind === "wake" ? [n.wake] : []));
    const mine = [...newer, wake].sort((a, b) => b.createdAt - a.createdAt);
    assert.deepEqual(uncertain(await s.page({ answers: { ...old, wakes: { ...old.wakes!, wakes: mine }, projectWakes: mine } })), [wake.id]);
    // It holds one of the run shown and was for another, which the run's own answer may say as well: it is one card.
    const waiting = { ...wake, id: "waits", state: "waiting" as const, hold: "outstanding" as const, sentAt: null, messageId: null };
    const others = [...newer, wake].map((w) => ({ ...w, run: "another-run" }));
    for (const [wakes, projectWakes] of [
      [[waiting], [waiting, ...others]],
      [
        [waiting, ...others],
        [waiting, ...others],
      ],
      [[waiting, ...others], [waiting]],
    ]) {
      const data = await s.page({ answers: { ...old, wakes: { ...old.wakes!, wakes }, projectWakes } });
      assert.deepEqual([uncertain(data), data.wakes!.map((w) => w.id)], [[wake.id], ["waits"]]);
    }
  } finally {
    await s.world.stop();
  }
});

test("the engine answers an uncertain wake-up behind more newer ones than it lists, and the page shows it", async () => {
  const s = await started("wake-limit", one());
  /** Finished wake-ups that are newer than any other: more than one answer lists. */
  const newer = (run: string) => {
    for (let i = 0; i < 130; i++) {
      const [id, at] = [`newer-${run}-${i}`, Date.now() + i];
      s.world.db
        .prepare("INSERT INTO team_wakes(id, run, recipient, state, created_at) VALUES (?, ?, ?, 'waiting', ?)")
        .run(id, run, s.world.keyOf("mobile"), at);
      s.world.db.prepare("UPDATE team_wakes SET state = 'cancelled', hold = NULL, settled_at = ? WHERE id = ?").run(at, id);
    }
  };
  const uncertain = async () => needs(await s.page(), null).filter((n) => n.kind === "wake");
  try {
    s.world.takes("auth", "uncertain");
    await s.world.wake();
    const [wake] = await uncertain();
    newer(s.run.id);
    assert.deepEqual(await uncertain(), [wake], "of the run shown");
    // The same of a run that ended, where it holds one of the next run's.
    s.world.runs.stop(s.run.id);
    const run = next(s);
    await s.world.propose("lead", {
      workstream: { create: { name: "More", purpose: "" } },
      tasks: [planTask("next", "Do the next thing", { agent: s.world.keyOf("auth"), reviewer: s.world.keyOf("docs") })],
    });
    const plan = s.world.plans.waitingFor(run.id)!;
    await s.world.claims.readWaiting(s.world.plans.named(plan.id));
    s.world.plans.approve(plan.id, plan.revision);
    await s.world.settled();
    await s.world.wake();
    newer(run.id);
    const later = await uncertain();
    assert.deepEqual(
      later.map((n) => n.id),
      [wake.id],
      "of the run before it",
    );
    assert.deepEqual(await act({ to: "wakes", change: { action: "dismiss", wake: (wake as { wake: string }).wake } }, ""), { ok: true });
    assert.deepEqual(await uncertain(), []);
  } finally {
    await s.world.stop();
  }
});

/** Another run of the project, started once the one before has ended. */
const next = (s: Awaited<ReturnType<typeof started>>, goal = "Write the help pages.") => s.world.runs.start(s.world.project, { goal, leader: s.leader });

test("what waits in a run that ended stays with the owner once another run has started: it names its run, and is settled there", async () => {
  const s = await started("earlier-late", one());
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    assert.equal((await s.page()).run?.state, "ended");
    // Another run is open when the turn is recorded.
    const second = next(s);
    assert.deepEqual(needs(await s.page(), null), []);
    await s.world.turn("auth", at + 1, "finished", [{ path: "src/other.ts", status: "M" }]);
    await s.world.housekeeping();
    let data = await s.page();
    assert.equal(data.run?.id, second.id);
    const [need, ...others] = needs(data, null);
    assert.deepEqual([need.kind, "task" in need && need.task, others.length], ["late", s.id("reset"), 0]);
    assert.ok("earlier" in need && need.earlier === s.run.id, "it says which run it belongs to");
    const its = inEarlier(data, need.earlier);
    assert.match(fromRun(its.run!), /“Get login stable\.”/);
    assert.match(foundLines(its, s.task(its, "reset")).join(" "), /^Codex · Auth's turn from .* changed src\/other\.ts\.$/);
    assert.equal(s.label(its, "reset"), "Done, after its review");
    // Its workstream lists it too, though the open run has no task there.
    const lane = s.task(its, "reset").workstream;
    assert.ok(lane !== null);
    assert.deepEqual([needs(data, lane).length, streamRows(data).find((r) => r.id === lane)?.needs], [1, 1]);
    // It stays once that second run has ended as well, and a third one is open.
    s.world.runs.stop(second.id);
    assert.deepEqual(needs(await s.page(), null), [need]);
    next(s, "Tidy up.");
    data = await s.page();
    assert.deepEqual(needs(data, null), [need]);
    const { mark } = inEarlier(data, s.run.id).taskStates![s.id("reset")];
    assert.deepEqual(await s.press(inEarlier(data, s.run.id), "reset", "clear-mark:late-change"), [
      posted(RUNS, { action: "clear-mark", task: s.id("reset"), mark, reason: "late-change" }),
    ]);
    data = await s.page();
    assert.deepEqual([needs(data, null), data.earlier], [[], []]);
  } finally {
    await s.world.stop();
  }
});

test("every kind of thing that waits in a run that ended is listed the same before and after the next one starts, and only what a run could still do is not", async () => {
  const s = await started("earlier-kinds", (key) => [
    planTask("said", "Say what changed", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stuck", "Fix the reset email", { agent: key("mobile"), reviewer: key("docs") }),
    planTask("wanted", "Keep people signed in"),
    planTask("away", "Check the tablet layout", { dependencies: ["said"], agent: key("mobile") }),
  ]);
  try {
    await s.propose("auth", "said", await s.accept("auth", "said"));
    await s.world.call("mobile", "report_progress", { claim: await s.accept("mobile", "stuck"), progress: "blocked", blocker: "I need the key." });
    s.world.runs.stop(s.run.id);
    // A session asks for the task nobody was named for: with claims on Ask, that waits for the owner.
    await s.world.call("docs", "claim_task", { task: s.id("wanted") });
    const kinds = (data: TeamPageData) => needs(data, null).flatMap((n) => ("task" in n ? [[n.kind, n.task]] : []));
    const ended = kinds(await s.page());
    assert.deepEqual(ended, [
      ["blocker", s.id("stuck")],
      ["confirm", s.id("said")],
      ["asks", s.id("wanted")],
    ]);
    next(s);
    const data = await s.page();
    assert.deepEqual(kinds(data), ended);
    const its = inEarlier(data, s.run.id);
    assert.deepEqual(whyYours(its, s.task(its, "said")), ["Its run has ended, so nothing completes it by itself. Confirm it or decline it in Plan."]);
  } finally {
    await s.world.stop();
  }
});

test("a task the owner put on hold themselves doesn't wait for them in a run that ended", async () => {
  const s = await started("earlier-held", one());
  try {
    s.world.runs.stop(s.run.id);
    const { schema: _s, revision: was, createdAt: _c, updatedAt: _u, ...stored } = s.world.state.task(s.id("reset"))!;
    s.world.state.update({ ...stored, status: "blocked", blocker: "Not before the holidays." }, was);
    const kinds = async () => needs(await s.page(), null).flatMap((n) => ("task" in n ? [n.kind] : []));
    assert.deepEqual(await kinds(), []);
    next(s);
    assert.deepEqual(await kinds(), []);
  } finally {
    await s.world.stop();
  }
});

test("work a review sent back is its session's in a run that ended too: letting them go on leaves nothing for the owner", async () => {
  const s = await started("earlier-sent-back", one());
  try {
    const claim = await s.accept("auth", "reset");
    for (let i = 0; i < 2; i++) {
      await s.propose("auth", "reset", claim);
      await s.review("reset", "changes-requested");
    }
    s.world.runs.stop(s.run.id);
    next(s);
    const kinds = async () => needs(await s.page(), null).flatMap((n) => ("task" in n ? [n.kind] : []));
    assert.deepEqual(await kinds(), ["disagreement"]);
    const its = inEarlier(await s.page(), s.run.id);
    assert.deepEqual(await act(taskActs(its, s.task(its, "reset")).find((a) => a.act === "clear-mark:disagreement")!.action, ""), { ok: true });
    assert.deepEqual(await kinds(), []);
    const returned = workspace(await s.board(), [], [], s.world.streams.snapshot()).taskById(s.id("reset"));
    assert.equal(planNeedsOwner(returned), false, "a stop cannot revive a cleared disagreement");
    assert.equal(planStatus(returned), "Changes requested");
    assert.deepEqual(await act({ to: "proposal", proposal: returned.proposal!.id, decision: "decline" }, ""), { ok: true });
    const board = await s.board();
    const raw = board.tasks.find((t) => t.id === s.id("reset"))!;
    assert.ok(raw.claim && !raw.proposal && raw.reviewDisagreement, "the surviving claim still has both historical verdicts");
    const continuing = workspace(board, [], [], s.world.streams.snapshot()).taskById(raw.id);
    assert.equal(planNeedsOwner(continuing), false, "declining a proposal does not restore the cleared Team mark");
    assert.equal(planStatus(continuing), "Claimed");
    assert.deepEqual(await kinds(), []);
    // The run can no longer create marks. A later disagreement on the same claim
    // belongs to Shared Working State and is distinct from the one just cleared.
    for (let i = 0; i < 2; i++) {
      await s.propose("auth", "reset", claim);
      const proposal = (await s.board()).tasks.find((t) => t.id === raw.id)!.proposal!.id;
      await s.review("reset", "changes-requested", proposal);
    }
    const latest = await s.board();
    const current = latest.tasks.find((t) => t.id === raw.id)!;
    assert.ok(current.reviewDisagreement && current.proposal);
    assert.ok(current.proposal.reviews.some((r) => r.counts && r.state === "changes-requested"));
    const fresh = workspace(latest, [], [], s.world.streams.snapshot()).taskById(raw.id);
    assert.equal(planNeedsOwner(fresh), true, "a cleared Team mark cannot hide a new disagreement after stop");
    assert.equal(planStatus(fresh), "Review disagreement");
    assert.deepEqual(await act({ to: "proposal", proposal: current.proposal.id, decision: "decline" }, ""), { ok: true });
    const declined = workspace(await s.board(), [], [], s.world.streams.snapshot()).taskById(raw.id);
    assert.equal(planNeedsOwner(declined), true, "declining the proposal must leave the new owner decision visible");
    assert.equal(planStatus(declined), "Review disagreement");
  } finally {
    await s.world.stop();
  }
});

test("after a stop a fresh review on the same proposal counts for the owner independently of the Team rule", async () => {
  const s = await started("review-after-stop", one());
  try {
    const { world } = s;
    world.claims.setSettings(world.project, { reviewTrust: "routing" });
    const { designation } = await world.claims.designate(world.project, world.keyOf("mobile"), ROLE.review);
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.review("reset", "changes-requested");
    world.runs.stop(s.run.id);
    const read = async () => workspace(await s.board(), [], [], world.streams.snapshot()).taskById(s.id("reset"));
    const returned = await read();
    assert.equal(planNeedsOwner(returned), false);
    const proposal = returned.proposal!.id;
    const { review } = await world.call("mobile", "review_task", { designation, proposal });
    await world.call("mobile", "review_task", { review, verdict: "approved", findings: [], summary: "The link works." });
    const approved = await read();
    assert.equal(approved.proposal?.id, proposal);
    assert.equal(approved.proposal?.confirmationNeeds, null);
    assert.equal(approved.planWork?.work.verdict, "approved");
    assert.equal(planStatus(approved), "Awaiting confirmation");
    assert.equal(planNeedsOwner(approved), true);
  } finally {
    await s.world.stop();
  }
});

test("a run with something that waits is answered however many runs came after it", async () => {
  const s = await started("earlier-many", one());
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    for (let i = 0; i < 60; i++) s.world.runs.stop(next(s, `Run ${i}`).id);
    next(s);
    assert.ok(!(await s.answers()).runs.runs.some((r) => r.id === s.run.id), "nothing waits in it, and it is older than what is listed");
    await s.world.turn("auth", at + 1, "finished", [{ path: "src/other.ts", status: "M" }]);
    await s.world.housekeeping();
    assert.deepEqual(
      needs(await s.page(), null).map((n) => [n.kind, "earlier" in n && n.earlier]),
      [["late", s.run.id]],
    );
  } finally {
    await s.world.stop();
  }
});

test("a wake-up that waits for another session's turn in the same folder names that session", async () => {
  const s = await started("folder", one());
  const auth = async () => wakeRows(await s.page()).find((r) => r.label === "Codex · Auth");
  try {
    const at = Date.now();
    await s.world.turn("mobile", at, null);
    await s.world.wake();
    assert.deepEqual([(await auth())?.value, (await auth())?.tone], ["Codex · Mobile is in a turn in the same folder", "neutral"]);
    await s.world.turn("mobile", at, "finished");
    await s.world.wake();
    assert.equal((await auth())?.value, "Sent, not read yet");
  } finally {
    await s.world.stop();
  }
});

test("agent messaging that is off is said before a run starts and while one is open, and the page never turns it on", async () => {
  const s = await started("messaging", one());
  try {
    assert.deepEqual([(await s.page()).messaging, messagingOff(await s.page())], [true, null]);
    s.world.messaging(false);
    s.sent.length = 0;
    let data = await s.page();
    assert.ok(
      s.sent.every((r) => r.method === "GET"),
      "reading it changes nothing",
    );
    assert.equal(needs(data, null)[0].kind, "messaging", "nothing else in the run moves by itself until it is on");
    assert.match(messagingOff(data)!, /^Agent messaging is off, so [^.]+\.$/);
    await s.world.wake();
    data = await s.page();
    // The engine's own hold says only that it isn't permitted. The page knows why.
    const auth = wakeRows(data).find((r) => r.label === "Codex · Auth")!;
    assert.deepEqual([auth.value, auth.tone], ["Agent messaging is off", "warning"]);
    // With no run open there is nothing under Needs you: the form that starts one says it.
    s.world.runs.stop(s.run.id);
    data = await s.page();
    assert.ok(!needs(data, null).some((n) => n.kind === "messaging") && messagingOff(data));
    s.world.messaging(true);
    assert.equal(messagingOff(await s.page()), null);
    // One that couldn't be read is not said to be off.
    assert.equal(messagingOff({ ...data, messaging: null }), null);
  } finally {
    await s.world.stop();
  }
});

test("a leader's event waits for a leader, a refusal by billing names only agents this run uses, and a closed session is said to be closed", async () => {
  const s = await started("holds", one());
  try {
    s.world.claims.removeDesignation(s.leader);
    let data = await s.page();
    const unsent = wakeRows(data).find((r) => r.label === "The run's leader");
    assert.deepEqual([unsent?.value, unsent?.tone], ["No leader to tell", "warning"]);
    assert.equal(data.billingHeld?.length, 0);
    s.world.refuses("codex", "Subscription Only has nothing left to use for Codex.");
    s.world.refuses("claude", "Nothing left for Claude Code either.");
    await s.world.wake();
    data = await s.page();
    assert.deepEqual(data.billingHeld, [
      { agent: "codex", agentName: "Codex", reason: "Subscription Only has nothing left to use for Codex." },
      { agent: "claude", agentName: "Claude Code", reason: "Nothing left for Claude Code either." },
    ]);
    assert.match(notices(data).find((n) => n.id === "billing")!.text, /Codex and Claude Code now, so wake-ups to them wait/);
    assert.equal(wakeRows(data).find((r) => r.label === "Codex · Auth")?.value, "Billing would refuse it");
    s.world.refuses("codex", null);
    s.world.refuses("claude", null);
    s.world.close("auth");
    await s.world.wake();
    data = await s.page();
    assert.equal(wakeRows(data).find((r) => r.label === "Codex · Auth")?.value, "Its session is closed");
    assert.notEqual(pageState(data), "nothing");
  } finally {
    await s.world.stop();
  }
});

test("in a run led for one workstream, a reviewer with the role for the whole project can't review: the page says so instead of waiting for it", async () => {
  const s = await started("lane", one());
  try {
    s.world.runs.stop(s.run.id);
    const lane = s.world.streams.snapshot().workstreams.find((w) => w.name === "Login fixes")!.id;
    const run = s.world.runs.start(s.world.project, { goal: "Tidy the lane.", leader: await s.world.scoped("lead", ROLE.lead, lane) });
    await s.world.propose("lead", {
      workstream: { existing: lane },
      tasks: [planTask("tidy", "Tidy the form", { agent: s.world.keyOf("auth"), reviewer: s.world.keyOf("docs") })],
    });
    const plan = s.world.plans.waitingFor(run.id)!;
    await s.world.claims.readWaiting(s.world.plans.named(plan.id));
    s.world.plans.approve(plan.id, plan.revision);
    await s.world.settled();
    const tidy = (data: TeamPageData) => data.tasks.find((t) => t.key === "tidy")!;
    const { offer } = (await s.world.call("auth", "list_tasks")).tasks.find((t: { id: string }) => t.id === onlyTask(s, run.id));
    const { claim } = await s.world.call("auth", "claim_task", { task: onlyTask(s, run.id), offer: offer.id });
    await s.world.call("auth", "report_progress", {
      claim,
      proposal: {
        revision: s.world.state.task(onlyTask(s, run.id))!.revision,
        evidence: [{ label: "Tests", ref: "tidy.test.ts" }],
        report: {
          revision: s.world.state.task(onlyTask(s, run.id))!.revision,
          criteria: [0, 1].map((index) => ({ index, status: "met", evidence: [0] })),
          summary: "Tidied.",
        },
      },
    });
    // The engine shows that reviewer nothing to review.
    const listed = async () => (await s.world.call("docs", "list_tasks")).tasks.find((t: { id: string }) => t.id === onlyTask(s, run.id))?.review;
    assert.equal(await listed(), undefined);
    let data = await s.page();
    assert.deepEqual([taskState(data, tidy(data)).label, taskActs(data, tidy(data)).some((a) => a.act === "give-role")], ["Yours to confirm", true]);
    assert.match(whyYours(data, tidy(data)).join(" "), /Docs and reviews hasn't the role to review in Login fixes.*Give it that role there/);
    await s.world.scoped("docs", ROLE.review, lane);
    assert.ok(await listed());
    data = await s.page();
    assert.deepEqual([taskState(data, tidy(data)).label, needs(data, null)], ["In review", []]);
  } finally {
    await s.world.stop();
  }
});

test("a run whose workstream the owner hid can't get a plan: the page says so with the control that shows it again, and a new run there is refused in words", async () => {
  const s = await started("hidden", one());
  try {
    s.world.runs.stop(s.run.id);
    const lane = s.world.streams.snapshot().workstreams.find((w) => w.name === "Login fixes")!.id;
    const leader = await s.world.scoped("lead", ROLE.lead, lane);
    const run = s.world.runs.start(s.world.project, { goal: "Tidy the lane.", leader });
    s.world.plans.describeWorkstream(lane, { hideFromAgents: true });
    let data = await s.page();
    const [first] = needs(data, null);
    assert.equal(first.kind, "hidden");
    assert.match(data.planBlocked?.message ?? "", /workstream "Login fixes", which you hid from agents/);
    assert.ok(!notices(data).some((n) => n.id === "needs-plan"), "the leader isn't said to be asked for one");
    // Stopped and started again: the engine refuses that leader, and the list says why beforehand.
    s.world.runs.stop(run.id);
    data = await s.page();
    assert.match(leaderLabel(data, data.leaders.find((l) => l.designation === leader)!), /Login fixes only, hidden from agents$/);
    const refused = await act({ to: "runs", change: { action: "start", project: s.world.project, goal: "Again.", leader, turnLimit: 5 } }, "");
    assert.ok(!refused.ok && /hid/.test(refused.message), JSON.stringify(refused));
    const show: TeamAction = { to: "plans", change: { action: "describe-workstream", workstream: lane, hideFromAgents: false } };
    assert.deepEqual(await act(show, ""), { ok: true });
    assert.deepEqual(await act({ to: "runs", change: { action: "start", project: s.world.project, goal: "Again.", leader, turnLimit: 5 } }, ""), { ok: true });
    data = await s.page();
    assert.deepEqual([data.planBlocked, needs(data, null)], [null, []]);
    assert.equal(leaderChange(data, s.world.keyOf("lead")), null);
  } finally {
    await s.world.stop();
  }
});

test("a card and its buttons are one answer of the engine: while the board and the run differ, nothing can be pressed", async () => {
  const s = await started("one-answer", one({ ownerOnly: true }));
  const acts = (data: TeamPageData) => taskActs(data, s.task(data, "reset")).map((a) => a.act);
  try {
    const claim = await s.accept("auth", "reset");
    await s.propose("auth", "reset", claim);
    await s.review("reset", "approved");
    const [board, answers] = [await s.board(), await s.answers()];
    const first = answers.runs.runs[0].work![0].proposal!.id;
    let data = await s.page({ board, answers });
    assert.deepEqual([s.task(data, "reset").proposal?.verdict, acts(data).includes("confirm")], ["approved", true]);
    // Its worker replaces the approved work. The run says so first, and then the board does.
    await s.propose("auth", "reset", claim);
    data = await s.page({ board });
    assert.deepEqual([s.task(data, "reset").proposal?.verdict ?? null, acts(data)], [null, []], "the new work isn't shown as approved, nor offered to confirm");
    assert.equal(canReassign(data, s.task(data, "reset")), false);
    data = await s.page({ answers });
    assert.deepEqual(acts(data), [], "nor is the old work, when the board has the new");
    data = await s.page();
    const confirm = taskActs(data, s.task(data, "reset")).find((a) => a.act === "confirm")!;
    assert.ok(confirm.action.to === "proposal" && confirm.action.proposal !== first);
    assert.equal(canReassign(data, s.task(data, "reset")), true);

    // The same for a claim, and for the revision the owner would approve.
    const held = await s.board();
    s.world.claims.revokeClaim(claim);
    data = await s.page({ board: held });
    assert.deepEqual([s.task(data, "reset").holder, s.task(data, "reset").blocker, acts(data)], [null, null, []]);
    const before = await s.board();
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...stored } = s.world.state.task(s.id("reset"))!;
    s.world.state.update({ ...stored, objective: "Something else entirely." }, revision);
    assert.deepEqual(acts(await s.page({ board: before })), [], "the edit isn't approved before it is shown");
    assert.ok(acts(await s.page()).includes("approve-task"));
  } finally {
    await s.world.stop();
  }
});

test("a verdict of a reviewer the owner replaced counts for nothing on the page, as it does for the engine", async () => {
  const s = await started("replaced", one());
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"), "not-applicable");
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    let data = await s.page();
    assert.deepEqual([s.task(data, "reset").proposal?.verdict, s.task(data, "reset").criteria.map((c) => c.reviewer)], ["approved", ["approved", "approved"]]);
    await s.world.claims.designate(s.world.project, s.world.keyOf("mobile"), ROLE.review);
    assert.deepEqual(await act({ to: "runs", change: { action: "set-reviewer", task: s.id("reset"), reviewer: s.world.keyOf("mobile") } }, ""), { ok: true });
    data = await s.page();
    assert.deepEqual([s.task(data, "reset").proposal?.verdict, s.task(data, "reset").criteria.map((c) => c.reviewer)], [null, [null, null]]);
    // The new reviewer hasn't looked yet: nothing is the owner's, and nobody's verdict is called advice.
    assert.deepEqual([s.label(data, "reset"), whyYours(data, s.task(data, "reset")), needs(data, null)], ["In review", [], []]);
  } finally {
    await s.world.stop();
  }
});

test("evidence carries the name of the session that proposed it, whoever holds the task now", async () => {
  const s = await started("author", one());
  try {
    const claim = await s.accept("auth", "reset");
    await s.propose("auth", "reset", claim);
    s.world.claims.revokeClaim(claim);
    s.world.runs.setAgent(s.id("reset"), s.world.keyOf("mobile"));
    await s.world.settled();
    await s.accept("mobile", "reset");
    const data = await s.page();
    assert.equal(s.task(data, "reset").holder, s.world.keyOf("mobile"));
    const said = criterionSaid(data, s.task(data, "reset"), 0);
    assert.deepEqual([said.length, said[0].text], [1, "tests: npm test"]);
    assert.match(said[0].by, /^Codex · Auth\b/);
  } finally {
    await s.world.stop();
  }
});

test("a task that was sent back once and then approved still says so", async () => {
  const s = await started("sent-back", one());
  const line = async () => earlierVerdicts(await s.page(), s.task(await s.page(), "reset"));
  try {
    const at = Date.now();
    const claim = await s.accept("auth", "reset");
    assert.equal(await line(), null);
    await s.propose("auth", "reset", claim);
    await s.review("reset", "changes-requested");
    assert.equal(await line(), null, "its state says that already");
    await s.propose("auth", "reset", claim);
    assert.equal(await line(), "Sent back once, then proposed again.");
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    assert.equal(s.label(await s.page(), "reset"), "Done, after its review");
    assert.equal(await line(), "Sent back once, then approved.");
  } finally {
    await s.world.stop();
  }
});

/** The owner edits the record of a task in its own form. */
function edit(s: Awaited<ReturnType<typeof started>>, key: string, change: Record<string, unknown>) {
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...stored } = s.world.state.task(s.id(key))!;
  s.world.state.update({ ...stored, ...change }, revision);
}

test("a task the owner set aside keeps its run open: the page says what they did, and opening it again or stopping the run settles it", async () => {
  for (const [change, label, says] of [
    [{ status: "cancelled" }, "Cancelled", /^You cancelled it.*Reopen it in Plan, or stop the run\.$/],
    [{ status: "blocked", blocker: "Waiting for a part." }, "Blocked by you", /^You set it to Blocked.*Set it back to Open/],
    [{ status: "in_progress" }, "Set in progress by you", /^You set it to In progress.*Set it back to Open/],
    [{ project: null }, "Moved out of this project", /^You moved it out of this project.*Put it back/],
  ] as const) {
    const s = await started(`aside-${label.length}`, one());
    try {
      edit(s, "reset", change);
      let data = await s.page();
      const acts = () => taskActs(data, s.task(data, "reset")).map((a) => a.act);
      assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset"), acts()], [label, ["aside"], ["stop-run"]], label);
      const progress = () => streamRows(data).map((row) => row.note);
      assert.equal(progress()[0], "0 of 1 done, 1 set aside");
      assert.ok(progress().every((note) => note === progress()[0]));
      assert.equal(rosterInput(data).all.note, progress()[0]);
      assert.equal(assignments(data, []).says, "1 set aside");
      assert.deepEqual(assignments(data, []).open, []);
      assert.match(asideAs(data, s.task(data, "reset"))!.says, says);
      const board = await s.board();
      assert.equal(s.world.claims.board().planRuns, undefined, "only the owner's workspace requests this context");
      const view = workspace(board, [], [], s.world.streams.snapshot());
      const scope = board.planRuns!.find((r) => r.id === s.run.id)!.stream!;
      assert.equal(view.plan(scope).active.length, 1, "the original run stays visible even after moving the task");
      assert.equal(view.settled(scope), false);
      if (label === "Moved out of this project") {
        assert.equal(view.plan(scope).decisions, 1);
        assert.equal(view.plan(scope).total, 0);
        const moved = view.taskById(s.id("reset"));
        assert.equal(view.plan(scope).moved[0], moved);
        assert.equal(view.plan(moved.stream).active.length, 0);
        assert.match(planStatus(moved), /Original Team run still open/);
      }
      assert.equal(stoppedAs(data, s.task(data, "reset")), null);
      if (label === "Cancelled") {
        assert.equal(view.plan(scope).total, 0);
        assert.equal(view.plan(scope).cancelled, 1);
        assert.match(planStatus(view.taskById(s.id("reset"))), /Team still needs/);
        const stop = taskActs(data, s.task(data, "reset"))[0];
        assert.ok(stop.danger && /can't be started again/.test(stop.question ?? ""), "asked first");
        assert.deepEqual(await s.press(data, "reset", "stop-run"), [posted(RUNS, { action: "stop", run: s.run.id })]);
        assert.equal(workspace(await s.board(), [], [], s.world.streams.snapshot()).settled(scope), true);
        data = await s.page();
        assert.deepEqual([data.run?.state, s.label(data, "reset"), needs(data, null)], ["ended", "Cancelled", []]);
        assert.equal(progress()[0], "0 of 1 done, 1 set aside");
        next(s);
        data = await s.page();
        assert.equal(progress()[0], "No tasks yet", "a later run starts with its own plan");
      } else {
        // Set back as it was: it is another revision, so what is left is to approve it.
        edit(s, "reset", { status: "open", blocker: null, project: s.world.project });
        data = await s.page();
        assert.deepEqual(
          [s.label(data, "reset"), s.needsOf(data, "reset"), acts().includes("approve-task")],
          ["Changed after approval", ["changed"], true],
          label,
        );
        assert.equal(progress()[0], "0 of 1 done, 1 changed after approval");
        await s.press(data, "reset", "approve-task");
        data = await s.page();
        assert.equal(progress()[0], "0 of 1 done");
      }
    } finally {
      await s.world.stop();
    }
  }
});

test("a task that was listed for something else when the owner set it aside says what they did", async () => {
  const s = await started("aside-later", (key) => [planTask("reset", "Fix the reset email", { reviewer: key("docs") })]);
  try {
    await s.world.housekeeping();
    assert.equal(s.label(await s.page(), "reset"), "Nobody is acting on it");
    edit(s, "reset", { project: null });
    const data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Moved out of this project", ["aside"]]);
  } finally {
    await s.world.stop();
  }
});

test("a finished task that was edited holds its run open until the owner approves it as it stands, and the page asks for that", async () => {
  const s = await started("edited-done", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs") }),
  ]);
  try {
    for (const [p, key] of [
      ["auth", "reset"],
      ["mobile", "stay"],
    ] as const) {
      const at = Date.now();
      await s.propose(p, key, await s.accept(p, key));
      await s.world.turn(p, at, "finished", [{ path: `src/${key}.ts`, status: "M" }]);
      await s.review(key, "approved");
      if (key === "reset") edit(s, key, { title: "Fix the reset email, everywhere" });
    }
    let data = await s.page();
    const view = workspace(await s.board(), [], [], s.world.streams.snapshot());
    const progress = view.plan(view.taskById(s.id("reset")).stream);
    assert.deepEqual(
      [progress.done, progress.total, progress.settled, progress.decisions],
      [2, 2, false, 1],
      "a full plan still shows the unresolved approval",
    );
    assert.deepEqual(
      [data.run?.state, s.label(data, "stay"), s.label(data, "reset"), s.needsOf(data, "reset"), s.needsOf(data, "stay")],
      ["running", "Done, after its review", "Done, changed after approval", ["changed"], []],
    );
    assert.match(changedText(data, s.task(data, "reset")), /It is done, but the run can't end until you approve it as it now stands\.$/);
    assert.deepEqual(
      streamRows(data).map((r) => r.note),
      ["1 of 2 done, 1 changed after approval", "1 of 2 done, 1 changed after approval"],
    );
    assert.equal(rosterInput(data).workstreams.find((w) => w.tasks.total)?.tasks.done, 1);
    assert.equal(assignments(data, []).says, "1 done but changed after approval, 1 complete");
    await s.press(data, "reset", "approve-task");
    data = await s.page();
    assert.deepEqual([data.run?.state, needs(data, null)], ["ended", []]);
    assert.deepEqual(
      streamRows(data).map((r) => r.note),
      ["2 of 2 done", "2 of 2 done"],
    );
    // Once the run ends, a title change in Plan cannot reopen the run or require a new approval.
    edit(s, "reset", { title: "Corrected reset email title" });
    data = await s.page();
    const edited = s.task(data, "reset");
    assert.ok(edited.revision > edited.approvedRevision);
    assert.deepEqual([data.run?.state, needs(data, null)], ["ended", []]);
    assert.deepEqual(
      streamRows(data).map((r) => r.note),
      ["2 of 2 done", "2 of 2 done"],
    );
    assert.equal(rosterInput(data).workstreams.find((w) => w.tasks.total)?.tasks.done, 2);
    assert.equal(taskState(data, edited).tone, "success");
    const { tasks } = await drawn(data);
    assert.match(tasks, /Corrected reset email title/);
    assert.doesNotMatch(tasks, /changed after approval|You approved revision/i);
  } finally {
    await s.world.stop();
  }
});

test("a finished task that the owner approves as it stands shows them what its run found about it", async () => {
  // ADR 0007: "Every file that needs the owner is shown to them, however many there are."
  const s = await started("found-done", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs") }),
  ]);
  try {
    for (const [p, key, path] of [
      ["auth", "reset", "src/billing/price.ts"],
      ["mobile", "stay", "src/billing/plans.ts"],
    ] as const) {
      const at = Date.now();
      await s.propose(p, key, await s.accept(p, key));
      await s.world.turn(p, at, "finished", [{ path, status: "M" }]);
      await s.review(key, "approved");
      assert.deepEqual(s.needsOf(await s.page(), key), ["confirm"]);
    }
    // Edited in Plan and then set to Done there, so nothing asks them to confirm it: approving it is what lets the run end.
    edit(s, "reset", { title: "Fix the reset email, everywhere" });
    edit(s, "reset", { status: "done", evidence: [{ label: "tests", ref: "npm test" }] });
    // Confirmed as it was shown: what was found isn't said again when only its title changes.
    await s.press(await s.page(), "stay", "confirm");
    edit(s, "stay", { title: "Keep everyone signed in" });
    let data = await s.page();
    assert.deepEqual([data.run?.state, s.needsOf(data, "reset"), s.needsOf(data, "stay")], ["running", ["changed"], ["changed"]]);
    const { needs: cards } = await drawn(data);
    assert.equal(cards.split("Approve as it now stands").length, 3);
    assert.ok(cards.includes("Codex · Auth changed src/billing/price.ts (billing)."), cards);
    assert.ok(!cards.includes("src/billing/plans.ts"), cards);
    await s.press(data, "stay", "approve-task");
    await s.press(await s.page(), "reset", "approve-task");
    data = await s.page();
    assert.deepEqual([data.run?.state, needs(data, null)], ["ended", []]);
  } finally {
    await s.world.stop();
  }
});

test("setting a run's task to Done in Plan says first that its run found something which only the Team page shows", async () => {
  // docs/team.md: "The project's plan and board don't show what a run found. So a task with something found about it isn't confirmed there".
  const s = await started("found-plan", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs") }),
  ]);
  try {
    for (const [p, key, path] of [
      ["auth", "reset", "src/billing/price.ts"],
      ["mobile", "stay", "src/stay.ts"],
    ] as const) {
      const at = Date.now();
      await s.propose(p, key, await s.accept(p, key));
      await s.world.turn(p, at, "finished", [{ path, status: "M" }]);
    }
    await s.review("reset", "approved");
    const { tasks } = await s.board();
    const says = (key: string, status: TaskStatus) => {
      const task = tasks.find((t) => t.id === s.id(key))!;
      return effects(task, { ...ownerRecord(task)!.input, status }, (id) => tasks.find((t) => t.id === id)?.status).join(" ");
    };
    const found = /Its run found something about it that you haven’t been shown here/;
    assert.match(says("reset", "done"), found);
    assert.match(says("reset", "done"), /The project’s Team page shows it/);
    // Not where nothing was found, nor for a change that leaves the finding for the owner.
    assert.doesNotMatch(says("stay", "done"), found);
    assert.doesNotMatch(says("reset", "open"), found);
  } finally {
    await s.world.stop();
  }
});

test("an approved proposal with a failed check shows both accounts at the owner's decision", async () => {
  const s = await started("failed", one());
  try {
    const at = Date.now();
    const claim = await s.accept("auth", "reset");
    const verification = [{ criterion: 0, what: "Delivery test", result: "failed" }];
    const criteria = [0, 1].map((index) => ({ index, status: "met", evidence: [0] }));
    const sent = await s.world.call("auth", "report_progress", {
      claim,
      proposal: {
        revision: 1,
        evidence: [{ label: "tests", ref: "delivery" }],
        report: { revision: 1, criteria, verification },
      },
    });
    assert.equal(sent.ok, true);
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    const data = await s.page();
    const task = s.task(data, "reset");
    const work = data.taskStates![s.id("reset")];
    assert.deepEqual(s.needsOf(data, "reset"), ["confirm"]);
    assert.match(whyYours(data, task).join(" "), /failed check/);
    assert.deepEqual(work.proposal?.verification, verification);
    assert.equal(work.reviews.find((r) => r.counts)?.summary, "Looked.");
    assert.equal(work.completed, null);
    const { NeedCard, Tasks } = await vite.ssrLoadModule("/src/TeamPage.tsx");
    const given = {
      data,
      send: async () => true,
      control: () => ({ busy: false, disabled: false }),
      outcome: () => null,
      openTask() {},
      inPlan: () => false,
      seeTask() {},
      seePlan() {},
      seeLeader() {},
      openMessaging() {},
    };
    const need = needs(data, null).find((n) => n.kind === "confirm")!;
    for (const html of [
      renderToStaticMarkup(createElement(NeedCard, { ...given, need })),
      renderToStaticMarkup(createElement(Tasks, { ...given, filter: null, open: task.id })),
    ]) {
      assert.match(html, /Worker verification.*Criterion 1.*Delivery test.*Failed/s);
      assert.match(html, /Reviewer approved the proposal.*Looked\./s);
    }
  } finally {
    await s.world.stop();
  }
});

test("an approval that can never complete its task says why, and what does", async () => {
  // Proposed without a report.
  const bare = await started("bare", one());
  try {
    const at = Date.now();
    const claim = await bare.accept("auth", "reset");
    await bare.world.call("auth", "report_progress", { claim, proposal: { revision: 1, evidence: [{ label: "tests", ref: "npm test" }] } });
    await bare.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await bare.review("reset", "approved");
    const data = await bare.page();
    assert.deepEqual([bare.label(data, "reset"), bare.needsOf(data, "reset")], ["Yours to confirm", ["confirm"]]);
    assert.deepEqual(whyYours(data, bare.task(data, "reset")), [
      "A review approved it, but its worker proposed it without a completion report, so the review doesn't complete it. Confirm it, or decline it.",
    ]);
    assert.deepEqual(
      taskActs(data, bare.task(data, "reset")).map((a) => a.act),
      ["confirm", "decline", "end-claim"],
    );
    // The engine's other reasons, each in words. With no room for its evidence, confirming would be refused as well.
    const told = (last: string) => {
      const work = data.taskStates![bare.id("reset")];
      return { ...data, taskStates: { ...data.taskStates, [bare.id("reset")]: { ...work, listed: { ...work.listed!, last } } } };
    };
    for (const last of ["reviewer-revoked", "separation", "evidence-full", "a-later-reason"]) {
      const [why, ...more] = whyYours(told(last), bare.task(data, "reset"));
      assert.deepEqual([more, /^A review approved it, but /.test(why), why.includes(last)], [[], true, false], why);
      const acts = taskActs(told(last), bare.task(data, "reset")).map((a) => a.act);
      assert.deepEqual([acts.includes("confirm"), acts.includes("decline")], [last !== "evidence-full", true], last);
    }
  } finally {
    await bare.world.stop();
  }
});

test("each thing found about a session's turns is said, with the session it is about, also one that was only offered the task", async () => {
  const s = await started("found", one());
  try {
    // Offered the task, it deletes a file and never takes it. A record of another turn is gone since.
    await s.world.turn("auth", Date.now(), "finished", [{ path: "docs/notes.md", status: "D" }]);
    await s.world.turn("auth", Date.now() + 1, "finished", []);
    s.world.db.prepare("DELETE FROM turn_records WHERE id = (SELECT max(id) FROM turn_records)").run();
    s.world.logRead(s.world.keyOf("mobile"), Date.now() + 60_000);
    s.world.runs.setAgent(s.id("reset"), s.world.keyOf("mobile"));
    await s.world.settled();
    const at = Date.now() + 2;
    await s.propose("mobile", "reset", await s.accept("mobile", "reset"));
    // Nothing had looked at the folder of the one that did the work, and its log is read at an earlier time than before.
    await s.world.turn("mobile", at, "finished", [{ path: "src/reset.ts", status: "M" }], false);
    await s.review("reset", "approved");
    const data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Yours to confirm", ["confirm"]]);
    assert.deepEqual(foundLines(data, s.task(data, "reset")).sort(), [
      "Codex · Auth deleted docs/notes.md. It had this task before, or was offered it.",
      "Nothing had looked at the folder of Codex · Mobile before one of its turns began, so what the turn changed isn't known in full.",
      "The computer's clock was set back while Codex · Mobile held it or was offered it, so a turn of that time may have no record.",
      "The record of a turn of Codex · Auth was removed, so what that turn changed can't be known. It had this task before, or was offered it.",
    ]);
  } finally {
    await s.world.stop();
  }
});

/** The id of the one task of a run. */
function onlyTask(s: Awaited<ReturnType<typeof started>>, run: string) {
  return s.world.runs.tasks(run)[0].task;
}

test("whoever has a part in a run is in it, named by its plan or not: what it asks is shown, and its agent's billing is said", async () => {
  // Two tasks for whoever takes them, and no reviewer named: only what sessions do puts them in the run.
  const nobody = { agent: null, reviewer: null };
  const s = await started("unnamed", () => [planTask("reset", "Fix the reset email", nobody), planTask("texts", "Translate the new texts", nobody)]);
  try {
    const requests = (["auth", "mobile", "docs"] as const).map((p) => ({
      id: p,
      agent: s.world.keyOf(p).split(":")[0],
      sessionId: p,
      kind: "permission" as const,
      toolName: "Bash",
    }));
    const asking = async () => (await s.page({ requests })).permissions.map((p) => p.id).sort();
    const billed = async () => (await s.page()).billingHeld?.map((b) => b.agent);
    s.world.refuses("codex", "Its plan allowance is used up.");
    assert.deepEqual([await asking(), await billed()], [[], []], "nobody but the leader is in it yet");
    // Offered a task by the owner, and not claimed yet.
    await s.world.claims.offer(s.id("texts"), s.world.state.task(s.id("texts"))!.revision, s.world.keyOf("mobile"));
    assert.deepEqual([await asking(), await billed()], [["mobile"], ["codex"]]);
    const claim = await s.world.claim("auth", s.id("reset"));
    await s.propose("auth", "reset", claim);
    assert.deepEqual(await asking(), ["auth", "mobile"]);
    // It takes the review, and waits for a permission before it can give a verdict.
    const designation = (await s.world.call("docs", "list_tasks")).designations[0].id;
    const proposal = (await s.page()).taskStates![s.id("reset")].proposal!.id;
    const { review } = await s.world.call("docs", "review_task", { designation, proposal });
    const data = await s.page({ requests });
    assert.deepEqual(data.permissions.map((p) => p.id).sort(), ["auth", "docs", "mobile"]);
    assert.ok(needs(data, null).some((n) => n.kind === "permission" && n.permission === "docs"));
    // Its part is over, and what it still waits for came from it: the request stays.
    await s.world.call("docs", "review_task", { review, verdict: "changes-requested", findings: [{ blocking: true, text: "It fails." }], summary: "Looked." });
    assert.deepEqual(await asking(), ["auth", "docs", "mobile"]);
  } finally {
    await s.world.stop();
  }
});

test("a report stays with the run, and the rubric keeps the latest word on each criterion, however many notes came after it", async () => {
  const s = await started("notes", one());
  try {
    const { world } = s;
    world.claims.setSettings(world.project, { limits: { writesPerMinute: 600 } });
    const rubric = (data: TeamPageData) => s.task(data, "reset").criteria.map((c) => [c.worker, c.by]);
    const updates = (data: TeamPageData) => data.conversation.flatMap((e) => (e.kind === "update" ? [updateText(e).summary] : []));
    const claim = await s.accept("auth", "reset");
    const revision = world.state.task(s.id("reset"))!.revision;
    const report = (p: Player, held: string, summary: string, criteria: Array<{ index: number; status: string }>) =>
      world.call(p, "report_progress", { claim: held, report: { revision, summary, criteria } });
    await report("auth", claim, "The first case works.", [
      { index: 0, status: "met" },
      { index: 1, status: "in-progress" },
    ]);
    const notes = Array.from({ length: 7 }, (_, i) => `Note ${i + 1}.`);
    for (const note of notes) await world.call("auth", "report_progress", { claim, note });
    let data = await s.page();
    assert.deepEqual(rubric(data), [
      ["met", null],
      ["in-progress", null],
    ]);
    assert.deepEqual(updates(data), ["The first case works.", ...notes]);
    // A later report has the last word on what it names, and on nothing else.
    await report("auth", claim, "The second one too.", [{ index: 1, status: "met" }]);
    for (const note of notes.slice(0, 6)) await world.call("auth", "report_progress", { claim, note });
    assert.deepEqual(rubric(await s.page()), [
      ["met", null],
      ["met", null],
    ]);
    // The task goes to another session. What the first said of its criteria is still the latest word, and says whose it is.
    world.claims.revokeClaim(claim);
    world.runs.setAgent(s.id("reset"), world.keyOf("mobile"));
    await world.settled();
    const second = await s.accept("mobile", "reset");
    await report("mobile", second, "Doing the second again.", [{ index: 1, status: "in-progress" }]);
    data = await s.page();
    assert.deepEqual(rubric(data), [
      ["met", world.keyOf("auth")],
      ["in-progress", null],
    ]);
    assert.equal(updates(data).length, 16);
    // A report that comes after a proposal is a later word than the proposal's.
    await s.propose("mobile", "reset", second);
    assert.deepEqual(rubric(await s.page()), [
      ["met", null],
      ["met", null],
    ]);
    await s.review("reset", "changes-requested");
    await report("mobile", second, "Working on the old account.", [{ index: 0, status: "in-progress" }]);
    data = await s.page();
    assert.deepEqual(
      s.task(data, "reset").criteria.map((c) => [c.worker, c.reviewer]),
      [
        ["in-progress", "not-met"],
        ["met", null],
      ],
    );
    // Every proposal and verdict is told as well, not only the ones that stand now.
    await s.propose("mobile", "reset", second);
    const told = (await s.page()).conversation.flatMap((e) => (e.kind === "update" && e.did !== "progress" ? [e.did] : []));
    assert.deepEqual(told, ["proposed", "changes-requested", "proposed"]);
    // Another revision has other criteria: nothing said of the earlier ones is said of these.
    const { schema: _s, revision: now, createdAt: _c, updatedAt: _u, ...task } = world.state.task(s.id("reset"))!;
    world.state.update({ ...task, acceptance: ["Something else."] }, now);
    assert.deepEqual(rubric(await s.page()), [[null, null]]);
  } finally {
    await s.world.stop();
  }
});

test("reports of one moment stand in the order they were sent: a correction right after a proposal has the last word", async () => {
  const s = await started("one-moment", one());
  /** Everything the sessions send from here on is sent at this one time. */
  const at = (time: number) => Object.assign(s.world.claims, { clock: () => time });
  try {
    const claim = await s.accept("auth", "reset");
    const revision = s.world.state.task(s.id("reset"))!.revision;
    const report = (summary: string, status: string) =>
      s.world.call("auth", "report_progress", { claim, report: { revision, summary, criteria: [{ index: 0, status }] } });
    const now = Date.now();
    at(now);
    await report("Begun.", "in-progress");
    await s.propose("auth", "reset", claim);
    await report("It fails after all.", "in-progress");
    await s.review("reset", "changes-requested");
    await report("Fixed.", "met");
    const data = await s.page();
    const told = data.conversation.flatMap((e) => (e.kind === "update" ? [[e.at === now, e.did, updateText(e).summary]] : []));
    assert.deepEqual(
      told.map(([same, did]) => [same, did]),
      ["progress", "proposed", "progress", "changes-requested", "progress"].map((did) => [true, did]),
    );
    assert.deepEqual([told[0][2], told[2][2], told[4][2]], ["Begun.", "It fails after all.", "Fixed."]);
    assert.equal(s.task(data, "reset").criteria[0].worker, "met");
    // The same where the last word is the correction.
    at(now + 1);
    await s.propose("auth", "reset", claim);
    await report("It fails again.", "in-progress");
    assert.equal(s.task(await s.page(), "reset").criteria[0].worker, "in-progress");
    const { updates, more } = s.world.claims.runUpdates(s.run.id, 2);
    assert.deepEqual([updates.map((u) => u.did), more], [["proposed", "progress"], 5]);
  } finally {
    await s.world.stop();
  }
});

test("the computer's clock set back five seconds: the later report still has the last word, and the page tells what was sent in its order", async () => {
  const s = await started("set-back", one());
  const at = (time: number) => Object.assign(s.world.claims, { clock: () => time });
  try {
    const claim = await s.accept("auth", "reset");
    const revision = s.world.state.task(s.id("reset"))!.revision;
    const report = (summary: string, status: string) =>
      s.world.call("auth", "report_progress", { claim, report: { revision, summary, criteria: [{ index: 0, status }] } });
    // As the page draws it: the run's own lines first, then what was sent.
    const told = (data: TeamPageData) =>
      conversation(data, null).flatMap((b) => (b.kind === "updates" ? b.entries.map((e) => e.did) : [b.entry.kind === "run" ? b.entry.event : b.entry.kind]));
    const begun = ["owner", "started", "plan-proposed", "plan-approved"];
    const now = Date.now();
    at(now);
    await report("Begun.", "in-progress");
    // A call that is refused is an event of the claim too, and sent nothing.
    await assert.rejects(report("Begun.", "no such status"));
    at(now - 5_000);
    await s.propose("auth", "reset", claim);
    let data = await s.page();
    assert.equal(s.task(data, "reset").criteria[0].worker, "met");
    assert.deepEqual(told(data), [...begun, "progress", "proposed"]);
    // The newest one is the last that was sent, also where only so many are answered.
    const { updates, more } = s.world.claims.runUpdates(s.run.id, 1);
    assert.deepEqual([updates.map((u) => [u.did, u.at]), more], [[["proposed", now - 5_000]], 1]);
    // And so on, while the clock hasn't caught up yet.
    at(now - 4_000);
    await s.review("reset", "changes-requested");
    at(now - 3_000);
    await report("It fails after all.", "in-progress");
    data = await s.page();
    assert.equal(s.task(data, "reset").criteria[0].worker, "in-progress");
    assert.deepEqual(told(data), [...begun, "progress", "proposed", "changes-requested", "progress"]);
    // The same from the board alone, for an engine that doesn't say where a run's tasks stand.
    const answers = await s.answers();
    const without = { ...answers, runs: { ...answers.runs, runs: answers.runs.runs.map(({ work: _, ...r }) => r) } } as TeamAnswers;
    at(now - 4_000);
    await report("Fixed.", "met");
    const old = s.task(await s.page({ answers: without }), "reset");
    assert.equal(old.criteria[0].worker, "met");
  } finally {
    await s.world.stop();
  }
});

test("the computer's clock set back between two runs: the one started last is the newest, and the one the page shows", async () => {
  const s = await started("set-back-runs", one());
  try {
    const { runs, project } = s.world;
    runs.stop(s.run.id);
    Object.assign(runs, { clock: () => s.run.startedAt - 5_000 });
    const second = runs.start(project, { goal: "Get sign-in stable.", leader: s.leader });
    runs.stop(second.id);
    assert.deepEqual(
      [runs.list(project).map((r) => r.id), runs.list().map((r) => r.id), runs.list(project, 1).map((r) => r.id)],
      [[second.id, s.run.id], [second.id, s.run.id], [second.id]],
    );
    assert.equal((await s.page()).run?.goal, "Get sign-in stable.");
  } finally {
    await s.world.stop();
  }
});

test("a run with more updates than one answer holds says how many came before, and shows them when asked", async () => {
  const s = await started("many", one());
  try {
    const claim = await s.accept("auth", "reset");
    for (let i = 1; i <= 8; i++) await s.world.call("auth", "report_progress", { claim, note: `Note ${i}.` });
    const read = async (updates: number) => {
      const load = await loadTeam(s.world.project, undefined, "", { updates });
      assert.ok(load.state === "ready");
      const data = await s.page({ answers: load.answers });
      return [data.moreUpdates, data.conversation.flatMap((e) => (e.kind === "update" ? [e.original] : []))];
    };
    assert.deepEqual(await read(3), [5, ["Note 6.", "Note 7.", "Note 8."]]);
    assert.deepEqual(await read(8), [0, Array.from({ length: 8 }, (_, i) => `Note ${i + 1}.`)]);
  } finally {
    await s.world.stop();
  }
});

test("each control that clears a reason names that one, sends it alone, and says what stays the owner's", async () => {
  const s = await started("reserved", one({ ownerOnly: true }));
  try {
    const claim = await s.accept("auth", "reset");
    for (let i = 0; i < 2; i++) {
      await s.propose("auth", "reset", claim);
      await s.review("reset", "changes-requested");
    }
    const data = await s.page();
    assert.deepEqual(data.taskStates![s.id("reset")].needsOwner, ["plan", "disagreement"]);
    const clears = taskActs(data, s.task(data, "reset")).filter((a) => a.act.startsWith("clear-mark"));
    const { mark } = data.taskStates![s.id("reset")];
    assert.deepEqual(
      clears.map((a) => [a.label, a.action]),
      [
        ["Drop the plan's mark", { to: "runs", change: { action: "clear-mark", task: s.id("reset"), mark, reason: "plan" } }],
        ["Let them go on", { to: "runs", change: { action: "clear-mark", task: s.id("reset"), mark, reason: "disagreement" } }],
      ],
    );
    assert.equal(clears[1].leaves, "you will still confirm it, because the plan marked it as yours.");
    assert.equal(clears[0].leaves, "it still waits for you, because two reviews in a row asked for changes.");
  } finally {
    await s.world.stop();
  }
});

/** The parts of the page as they are drawn from this data. */
async function drawn(data: TeamPageData): Promise<Record<"leader" | "conversation" | "plan" | "tasks" | "needs" | "status", string>> {
  const { Conversation, Leader, NeedCard, RunStatus, Tasks } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const { PlanView } = await vite.ssrLoadModule("/src/TeamPlan.tsx");
  const shared = { data, send: async () => true, control: () => ({ busy: false, disabled: false }), outcome: () => null };
  const links = { openTask() {}, inPlan: () => true, seeTask() {}, seePlan() {}, seeLeader() {}, openMessaging() {}, openSession() {} };
  // biome-ignore lint/suspicious/noExplicitAny: vite loads the parts without their types
  const draw = (part: any, more: object = {}) =>
    renderToStaticMarkup(createElement(part, { ...shared, ...links, ...more }))
      .replaceAll("<!-- -->", "")
      .replaceAll("&#x27;", "'");
  return {
    leader: draw(Leader, { section: { current: null } }),
    conversation: draw(Conversation, { filter: null }),
    plan: draw(PlanView, { edit: null, setEdit() {}, savedEdit() {} }),
    tasks: draw(Tasks, { filter: null, open: data.tasks[0]?.id ?? null }),
    needs: needs(data, null)
      .map((need) => draw(NeedCard, { need, data: "earlier" in need ? inEarlier(data, need.earlier) : data }))
      .join(""),
    status: draw(RunStatus),
  };
}

test("before a run starts, billing is said for the leader chosen, also one whose session is closed, and where it can't be told", async () => {
  const s = await started("billing-first", one());
  try {
    s.world.runs.stop(s.run.id);
    // Nobody of the leader's agent is listed any more. It leads the project all the same, so it can still be chosen.
    s.world.close("lead");
    s.world.close("docs");
    s.world.refuses("claude", "Subscription Only is on, and Claude Code's plan is used up.");
    const data = await s.page();
    assert.ok(!data.candidates!.some((c) => c.startsWith("claude:")) && data.leaders.some((l) => l.session === s.world.keyOf("lead")));
    const { status } = await drawn(data);
    assert.match(status, /<option[^>]* selected=""[^>]*>Claude Code · /, "it is the one the form shows");
    assert.match(status, /Billing would refuse deliveries to Claude Code now.*That includes this leader\..*Claude Code's plan is used up\./);
    // Whoever else the run could use is still said, and a leader that isn't refused isn't said to be.
    s.world.refuses("claude", null);
    s.world.refuses("codex", "Codex's plan is used up.");
    const other = (await drawn(await s.page())).status;
    assert.match(other, /Billing would refuse deliveries to Codex now.*Codex's plan is used up\./);
    assert.doesNotMatch(other, /That includes this leader|can't tell/);
    s.world.refuses("codex", null);
    assert.doesNotMatch((await drawn(await s.page())).status, /[Bb]illing/);
    // An agent the engine says nothing of, sessions that couldn't be read, and an engine that doesn't answer it at all.
    const answers = await s.answers();
    const without = { ...answers.wakes!, billing: answers.wakes!.billing.filter((b) => b.agent !== "claude") };
    assert.match(
      (await drawn(await s.page({ answers: { ...answers, wakes: without } }))).status,
      /can't tell whether billing would refuse deliveries to Claude Code now/,
    );
    assert.match(
      (await drawn(await s.page({ answers: { ...answers, candidates: null } }))).status,
      /sessions couldn't be read, so billing isn't checked for them/,
    );
    assert.match(
      (await drawn(await s.page({ answers: { ...answers, wakes: null } }))).status,
      /can't tell whether billing would refuse deliveries to this run's sessions/,
    );
  } finally {
    await s.world.stop();
  }
});

test("an engine that lacks something this page reads, or answers it as an earlier one did, never breaks the page", async () => {
  const s = await started("older", (key) => [...one()(key), planTask("texts", "Translate the new texts", { agent: key("mobile"), reviewer: key("docs") })]);
  try {
    s.world.takes("auth", "uncertain");
    await s.world.wake();
    const claim = await s.accept("auth", "reset");
    await s.world.call("auth", "report_progress", { claim, note: "Halfway." });
    await s.propose("auth", "reset", claim);
    await s.review("reset", "changes-requested");
    const [answers, board] = [await s.answers(), await s.board()];
    type Read = { answers: TeamAnswers; board: Board };
    type Loose = Record<string, unknown>;
    const runs = (r: Read) => r.answers.runs.runs as unknown as Loose[];
    const work = (r: Read) =>
      r.answers.runs.runs.flatMap((x) => x.work ?? []) as unknown as Array<{ rubric: Array<{ findings: Loose[] }>; proposal: Loose | null } & Loose>;
    const without = (of: (r: Read) => Loose[], ...keys: string[]) =>
      keys.map((key): [string, (r: Read) => void] => [key, (r) => of(r).forEach((x) => void delete x[key])]);
    const earlier: Array<[string, (r: Read) => void]> = [
      ...without(runs, "leaderScope", "leaders", "sessions", "turns", "unfinished", "planBlocked", "planStalled", "work"),
      ...without(work, "sentBack", "late"),
      ...without((r) => work(r).flatMap((w) => w.rubric), "latest"),
      ...without((r) => work(r).flatMap((w) => w.rubric.flatMap((c) => c.findings)), "review"),
      ...without((r) => work(r).flatMap((w) => (w.proposal ? [w.proposal] : [])), "by"),
      ...without((r) => (r.answers.wakes ? [r.answers.wakes as unknown as Loose] : []), "billing", "unsent"),
      ...without((r) => [...(r.answers.wakes?.wakes ?? []), ...r.answers.projectWakes] as unknown as Loose[], "heldBy"),
      ...without((r) => [r.board as unknown as Loose], "waitingLoops", "teamRoles", "roleScopes"),
      ["no wake-ups", (r) => void (r.answers.wakes = null)],
      ["no updates", (r) => void (r.answers.updates = null)],
      ["every loop's one limit", (r) => void ((r.board as unknown as Loose).waitingLoopsMore = true)],
    ];
    const read = async (changes: typeof earlier) => {
      const r = structuredClone({ answers, board });
      for (const [, change] of changes) change(r);
      const data = await s.page(r);
      const text = await drawn(data);
      for (const [part, html] of Object.entries(text)) assert.doesNotMatch(html, /undefined|\[object|NaN/, part);
      return data;
    };
    for (const one of earlier) await assert.doesNotReject(read([one]), `without ${one[0]}`);
    // The ones that leave the tasks' own answer in place, all at once: what it did say is still shown.
    const rest = await read(earlier.filter(([name]) => name !== "work"));
    assert.deepEqual(
      s.task(rest, "reset").criteria.map((c) => [c.worker, c.by, c.reviewer]),
      [
        ["met", null, "not-met"],
        ["met", null, null],
      ],
    );
    // An earlier engine cut the loops of every project together, and didn't say whose are missing.
    assert.equal((await read([earlier.at(-1)!])).moreLoops, true);
    await read(earlier);
  } finally {
    await s.world.stop();
  }
});

test("a former leader whose conversation can't be read any more is said to be missing; one that said nothing isn't", async () => {
  const s = await started("unread", one());
  try {
    const missing = (data: TeamPageData) => data.conversation.flatMap((e) => (e.kind === "missing" ? [[e.of, e.why]] : []));
    const said = (data: TeamPageData) => data.conversation.flatMap((e) => (e.kind === "leader-said" ? [e.text] : []));
    const [lead, docs] = [s.world.keyOf("lead"), s.world.keyOf("docs")];
    assert.deepEqual(missing(await s.page()), [], "it has said nothing yet");
    s.world.say("lead", "agent", "Sign-in comes first.");
    await new Promise((r) => setTimeout(r, 5));
    const next = await s.world.claims.designate(s.world.project, docs, ROLE.lead);
    s.world.runs.setLeader(s.run.id, next.designation);
    assert.deepEqual([said(await s.page()), missing(await s.page())], [["Sign-in comes first."], []]);
    s.world.db.prepare("UPDATE sessions SET file = file || '.gone' WHERE key = ?").run(lead);
    const data = await s.page();
    assert.deepEqual([said(data), missing(data)], [[], [[lead, "unread"]]]);
    assert.match((await drawn(data)).conversation, /What Claude Code · .* said couldn't be read just now\./);
    // The route answers everyone else as it did: a list, empty here, and an error where the session's plan is asked for.
    const route = async (query: string) => {
      const answer = await globalThis.fetch(`/api/sessions/${encodeURIComponent(lead)}/conversation${query}`);
      return [answer.status, answer.ok ? await answer.json() : null];
    };
    assert.deepEqual([await route(""), await route("?limit=5"), (await route("?plan=1"))[0]], [[200, []], [200, []], 503]);
  } finally {
    await s.world.stop();
  }
});

test("letting them go on leaves the plan's mark: a review that approves it then still leaves it to the owner", async () => {
  const s = await started("one-reason", one({ ownerOnly: true }));
  try {
    const at = Date.now();
    const claim = await s.accept("auth", "reset");
    for (let i = 0; i < 2; i++) {
      await s.propose("auth", "reset", claim);
      await s.review("reset", "changes-requested");
    }
    await s.press(await s.page(), "reset", "clear-mark:disagreement");
    assert.deepEqual((await s.page()).taskStates![s.id("reset")].needsOwner, ["plan"]);
    await s.propose("auth", "reset", claim);
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    const data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Yours to confirm", ["confirm"]]);
    const left = taskActs(data, s.task(data, "reset")).filter((a) => a.act.startsWith("clear-mark"));
    assert.deepEqual(
      left.map((a) => [a.act, a.leaves]),
      [["clear-mark:plan", "its review can then complete it."]],
    );
    await s.press(data, "reset", "confirm");
    assert.equal(s.world.state.task(s.id("reset"))?.status, "done");
  } finally {
    await s.world.stop();
  }
});

// Held here so that a reason or a state the engine adds is given its words before this passes again.
const everyReason: Record<NeedsOwnerReason, true> = {
  plan: true,
  owner: true,
  "sensitive-change": true,
  unassessed: true,
  disagreement: true,
  unassignable: true,
  "late-change": true,
};
const phases: Record<TeamTaskView["phase"], true> = { waiting: true, offered: true, claimed: true, owner: true };
void [everyReason, phases];

/** The page as it is where the engine says this of a task instead: for what takes hours, or a broken folder, to come about. */
const told = (s: Awaited<ReturnType<typeof started>>, data: TeamPageData, key: string, change: Partial<TeamTaskView>): TeamPageData => ({
  ...data,
  taskStates: { ...data.taskStates, [s.id(key)]: { ...data.taskStates![s.id(key)], ...change } },
});
const listed = (reason: string, last: string | null = null) => ({ listed: { id: null, reason, at: 1, last } });

test("a blocked worker is said to be its leader's to answer first, and the owner's once nobody else will, with why and what settles it", async () => {
  const s = await started("blocked", one());
  try {
    const claim = await s.accept("auth", "reset");
    await s.world.call("auth", "report_progress", { claim, progress: "blocked", blocker: "I need the mail server's address." });
    let data = await s.page();
    assert.deepEqual([s.needsOf(data, "reset"), data.taskStates![s.id("reset")].listed], [["blocker"], null]);
    assert.match(blockedAs(data, s.task(data, "reset")), /^Its leader is asked first\. You can answer it too, in its worker's conversation\.$/);
    assert.match((await drawn(data)).needs, /I need the mail server's address\..*Open its worker's conversation/);
    // Nobody leads the run any more, so the engine lists it for the owner.
    s.world.claims.removeDesignation(s.leader);
    data = await s.page();
    assert.deepEqual(
      [s.needsOf(data, "reset"), data.taskStates![s.id("reset")].listed?.last, stoppedAs(data, s.task(data, "reset"))],
      [["blocker"], "no-leader", null],
    );
    const says = (last: string) => blockedAs(told(s, data, "reset", listed("worker-blocked", last)), s.task(data, "reset"));
    assert.match(
      says("no-leader"),
      /^No leader is asked about it: this run has none now, or its worker leads it\. Answer it in its worker's conversation, change the task in Plan, or end its claim\.$/,
    );
    assert.match(says("unanswered"), /^Its leader was told, and ended its turn without an answer\. Answer it/);
    assert.match(says("answered"), /^It is still blocked after its leader's answers, so its leader is asked no more\. Answer it/);
    assert.match(
      says("circular"),
      /^It waits for a task that waits for it, so neither can go on and its leader isn't asked\. Answer it in its worker's conversation, change the task/,
    );
    assert.match(says("a-later-reason"), /^Nobody else will act on it now\. Answer it/);
    assert.deepEqual(await s.press(data, "reset", "end-claim"), [posted("/api/v1/working-state/claims", { action: "revoke", claim })]);
    assert.equal(s.label(await s.page(), "reset"), "Claim ended");
  } finally {
    await s.world.stop();
  }
});

test("a reviewer without the role is given it with one press, for the whole project or for the one workstream its task is in", async () => {
  const s = await started("give-role", one(), { reviewer: false });
  try {
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    let data = await s.page();
    const give = taskActs(data, s.task(data, "reset")).find((a) => a.act === "give-role");
    assert.deepEqual(
      [give?.label, give?.leaves],
      ["Give its reviewer the role", "Claude Code · Docs and reviews becomes a Reviewer in this whole project, for this task and others."],
    );
    assert.deepEqual(await s.press(data, "reset", "give-role"), [
      posted("/api/v1/working-state/designations", { action: "designate", project: s.world.project, session: s.world.keyOf("docs"), role: ROLE.review }),
    ]);
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), needs(data, null)], ["In review", []]);
  } finally {
    await s.world.stop();
  }
  const lane = await inLane("give-role-lane");
  try {
    let data = await lane.page();
    assert.deepEqual([lane.label(data), lane.needsOf(data)], ["Yours to confirm", ["confirm"]]);
    const give = taskActs(data, lane.task(data)).find((a) => a.act === "give-role")!;
    assert.equal(give.leaves, "Claude Code · Docs and reviews becomes a Reviewer in Login fixes, for this task and others there.");
    lane.sent.length = 0;
    assert.deepEqual(await act(give.action, ""), { ok: true });
    const [asked, applied, ...rest] = lane.sent.splice(0);
    const request = { kind: "grant", project: lane.world.project, scope: lane.lane, session: lane.world.keyOf("docs"), role: ROLE.review };
    assert.deepEqual([asked, rest], [posted("/api/v1/working-state/designations", { action: "scope-preview", request }), []]);
    assert.equal((applied.body as { action: string }).action, "scope-apply");
    data = await lane.page();
    assert.deepEqual([lane.label(data), needs(data, null)], ["In review", []]);
  } finally {
    await lane.world.stop();
  }
});

/** A run led for one workstream, with one task of it proposed as done by its worker. Its reviewer has a role for the whole project only. */
async function inLane(name: string, proposed = true) {
  const s = await started(name, one());
  s.world.runs.stop(s.run.id);
  const lane = s.world.streams.snapshot().workstreams.find((w) => w.name === "Login fixes")!.id;
  const run = s.world.runs.start(s.world.project, { goal: "Tidy the lane.", leader: await s.world.scoped("lead", ROLE.lead, lane) });
  await s.world.propose("lead", {
    workstream: { existing: lane },
    tasks: [planTask("tidy", "Tidy the form", { agent: s.world.keyOf("auth"), reviewer: s.world.keyOf("docs") })],
  });
  const plan = s.world.plans.waitingFor(run.id)!;
  await s.world.claims.readWaiting(s.world.plans.named(plan.id));
  s.world.plans.approve(plan.id, plan.revision);
  await s.world.settled();
  const id = onlyTask(s, run.id);
  const task = (data: TeamPageData) => data.tasks.find((t) => t.id === id)!;
  if (proposed) {
    const { offer } = (await s.world.call("auth", "list_tasks")).tasks.find((t: { id: string }) => t.id === id);
    const { claim } = await s.world.call("auth", "claim_task", { task: id, offer: offer.id });
    const { revision } = s.world.state.task(id)!;
    const criteria = [0, 1].map((index) => ({ index, status: "met", evidence: [0] }));
    const proposal = { revision, evidence: [{ label: "Tests", ref: "tidy.test.ts" }], report: { revision, criteria, summary: "Tidied." } };
    await s.world.call("auth", "report_progress", { claim, proposal });
  }
  return {
    ...s,
    lane,
    id,
    task,
    label: (data: TeamPageData) => taskState(data, task(data)).label,
    needsOf: (data: TeamPageData) => needs(data, null).flatMap((n) => ("task" in n && n.task === id ? [n.kind] : [])),
  };
}

test("a task whose part of the project was suspended is delegated to it again from the page, before the owner approves it as it stands", async () => {
  const s = await inLane("adrift", false);
  try {
    const suspend = async () => {
      const { token } = s.world.claims.previewScope({ kind: "suspend", project: s.world.project, scope: s.lane });
      await s.world.claims.applyScope(token);
    };
    await suspend();
    // Suspending makes another revision, and so does delegating again: that comes first, so one approval is enough.
    let data = await s.page();
    const acts = () => taskActs(data, s.task(data)).map((a) => a.act);
    assert.deepEqual([s.label(data), s.needsOf(data), acts().slice(0, 2)], ["Changed after approval", ["changed"], ["delegate-task", "approve-task"]]);
    assert.match(
      (await drawn(data)).needs,
      /Login fixes was suspended for its tasks, so no session can do anything with this one\. Delegate it there again and approve it as it then stands\..*Delegate it again.*Approve as it now stands/,
    );
    // The owner approves it first all the same: then nothing goes on until it is delegated.
    const press = async (what: string) => {
      const found = taskActs(data, s.task(data)).find((a) => a.act === what);
      assert.ok(found, what);
      s.sent.length = 0;
      assert.deepEqual(await act(found.action, ""), { ok: true });
      data = await s.page();
      return s.sent.filter((r) => r.method === "POST").map((r) => r.body as { action: string; request?: unknown });
    };
    await press("approve-task");
    assert.deepEqual([s.label(data), s.needsOf(data), acts()], ["Its workstream is unavailable", ["stopped"], ["delegate-task"]]);
    const stopped = stoppedAs(data, s.task(data));
    assert.match(stopped!.says, /^Login fixes was suspended for its tasks, so no session can do anything with this one\. Delegate it there again/);
    assert.deepEqual([stopped!.settles, stopped!.talk], [["delegate-task"], null]);
    const [asked, applied] = await press("delegate-task");
    assert.deepEqual([asked.request, applied.action], [{ kind: "delegate", project: s.world.project, scope: s.lane, task: s.id }, "scope-apply"]);
    assert.deepEqual([s.label(data), s.needsOf(data)], ["Changed after approval", ["changed"]]);
    assert.ok(!acts().includes("delegate-task"));
    await press("approve-task");
    // Suspending it ended its offer, which the owner makes again now that somebody can take it.
    assert.deepEqual([s.label(data), s.needsOf(data), acts()[0]], ["Offer ended", ["stopped"], "offer-again"]);
    await press("offer-again");
    assert.deepEqual([s.label(data), s.needsOf(data)], ["Offered", []]);
    // A part the engine can't delegate to now: its words, and nothing changed.
    await suspend();
    data = await s.page();
    const again = taskActs(data, s.task(data)).find((a) => a.act === "delegate-task")!;
    s.world.db.prepare("UPDATE workstreams SET state = 'archived', archived_at = 1 WHERE id = ?").run(s.lane);
    assert.deepEqual(await act(again.action, ""), { ok: false, message: "Check project identity, active workstream and agent settings." });
  } finally {
    await s.world.stop();
  }
  // One that a session holds: its claim is ended first, and only that is offered. Approving it now would be for nothing.
  const held = await inLane("adrift-held");
  try {
    const { token } = held.world.claims.previewScope({ kind: "suspend", project: held.world.project, scope: held.lane });
    await held.world.claims.applyScope(token);
    let data = await held.page();
    assert.deepEqual(held.needsOf(data), ["changed"]);
    assert.match(adriftAs(data, held.task(data))!, /End its claim, then delegate it there again and approve it as it then stands\.$/);
    const card = (await drawn(data)).needs;
    assert.ok(card.includes("End its claim</button>") && !card.includes("Approve as it now stands</button>"), card);
    assert.deepEqual(await act(taskActs(data, held.task(data)).find((a) => a.act === "end-claim")!.action, ""), { ok: true });
    data = await held.page();
    assert.equal(taskActs(data, held.task(data))[0].act, "delegate-task");
    // A part that can't be verified and wasn't suspended has the task still: delegating it there would be refused, so it isn't offered.
    const { suspended: _s, ...rest } = held.task(data);
    const unread = { ...rest, suspended: false };
    assert.ok(!taskActs(data, unread).some((a) => a.act === "delegate-task"));
    assert.match(adriftAs(data, unread)!, /^Login fixes can't be verified now, .* If the workstream is archived, restore it\./);
    // Suspended, and archived since: there is nothing to delegate it to until it is restored, and that is what is said.
    held.world.db.prepare("UPDATE workstreams SET state = 'archived', archived_at = 1 WHERE id = ?").run(held.lane);
    data = await held.page();
    assert.ok(!taskActs(data, held.task(data)).some((a) => a.act === "delegate-task"));
    assert.match(adriftAs(data, held.task(data))!, /^Login fixes can't be verified now, .* If the workstream is archived, restore it\./);
  } finally {
    await held.world.stop();
  }
});

test("a scope change that would end anything the page doesn't show isn't made", async () => {
  const s = await inLane("hidden-effects", false);
  try {
    // Another leader for the workstream would end the one it has, and its offers with it: the page asks for no such thing.
    const request = { kind: "grant" as const, project: s.world.project, scope: s.lane, session: s.world.keyOf("mobile"), role: ROLE.lead };
    s.sent.length = 0;
    const answer = await act({ to: "scope", request }, "");
    assert.ok(!answer.ok && /^Not done: it would also end the role another session has there\./.test(answer.message), JSON.stringify(answer));
    assert.deepEqual(
      s.sent.map((r) => (r.body as { action: string }).action),
      ["scope-preview"],
    );
    // And a task that a session was offered isn't delegated from under it.
    const open = await act({ to: "scope", request: { kind: "delegate", project: s.world.project, scope: "", task: s.id } }, "");
    assert.deepEqual(open, { ok: false, message: "Not done: something on this task is still open. End its offer or its claim first." });
  } finally {
    await s.world.stop();
  }
});

test("a session that holds a task and can't hand in its work is the owner's to settle, by ending its claim", async () => {
  const s = await started("note-cap", one());
  try {
    const { limits } = s.world.claims.settings(s.world.project);
    const claim = await s.accept("auth", "reset");
    s.world.claims.setSettings(s.world.project, { limits: { ...limits, notesPerClaim: 1, writesPerMinute: 100 } });
    await s.world.call("auth", "report_progress", { claim, note: "Begun." });
    // Its notes are used up, and its completion is still taken: nobody is asked for anything until that is used up as well.
    assert.deepEqual([s.label(await s.page(), "reset"), s.needsOf(await s.page(), "reset")], ["May be working", []]);
    for (let i = 0; i < NOTES_AT_CAP.standing + NOTES_AT_CAP.proposals; i++) await s.propose("auth", "reset", claim);
    await s.review("reset", "changes-requested");
    const data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Can't hand in its work", ["stopped"]]);
    const says = (last: string) => stoppedAs(told(s, data, "reset", listed("worker-cannot-report", last)), s.task(data, "reset"))!;
    assert.deepEqual([data.taskStates![s.id("reset")].listed?.last, says("note-cap").settles], ["note-cap", ["end-claim"]]);
    assert.match(
      says("note-cap").says,
      /^Codex · Auth has written every report one claim may have, so it can't propose this work as done\. End its claim, then offer the task again\.$/,
    );
    assert.match(says("no-tool").says, /^Codex · Auth isn't given the tool to report with/);
    assert.match(says("a-later-reason").says, /^Codex · Auth can't propose this work as done now\. End its claim/);
    await s.press(data, "reset", "end-claim");
    assert.equal(s.label(await s.page(), "reset"), "Claim ended");
  } finally {
    await s.world.stop();
  }
});

test("what an approved task still waits for is said beside it, and is the owner's only once it has waited too long", async () => {
  const s = await started("waits", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs"), dependencies: ["reset"] }),
  ]);
  try {
    const at = Date.now();
    s.world.looks(false);
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    let data = await s.page();
    assert.deepEqual([s.label(data, "reset"), needs(data, null)], ["Approved in review", []]);
    assert.equal(waitsAs(data, s.task(data, "reset")), "It completes by itself once the folders its sessions worked in have been looked at.");
    assert.equal(waitsAs(data, s.task(data, "stay")), "It can start once what it comes after is done.");
    assert.match((await drawn(data)).tasks, /It completes by itself once the folders its sessions worked in have been looked at\./);
    const waiting = (waits: string) => waitsAs(told(s, data, "reset", { waits }), s.task(data, "reset"));
    for (const code of ["room", "session-unread", "folder-unread", "turn-open", "changes-pending", "history", "folder", "completion"])
      assert.ok(waiting(code) && waiting(code) !== waiting("a-later-reason"), code);
    assert.equal(waiting("a-later-reason"), "It goes on by itself, once something this page has no words for has happened.");
    // Its holder waits on something it started (docs/team-recovery.md): said with what and until about when, and its
    // own line about it as its own words. The page has words for that, whatever kind a later engine names.
    const until = at + 30 * 60_000;
    const background = (kind: string, note = "") =>
      waitsAs(told(s, data, "reset", { waits: "background", background: { kind, note, until } }), s.task(data, "reset"));
    assert.equal(
      background("ci"),
      `Its holder started a CI check and waits for it until about ${clock(until)}. It is asked for nothing meanwhile, and is woken for the task by then.`,
    );
    assert.equal(
      background("tests", "The full suite."),
      `Its holder started its tests and waits for it until about ${clock(until)}. It is asked for nothing meanwhile, and is woken for the task by then. In its own words: “The full suite.”`,
    );
    // One that the engine noted is the engine's word, and only that very line is.
    assert.equal(
      background("ci", NOTED_WAIT.note),
      `Its branch's checks run, and it waits for them until about ${clock(until)}. It is asked for nothing meanwhile, and is woken for the task by then. ${NOTED_WAIT.note}`,
    );
    assert.match(background("ci", "Noted by Agent Connector: approved by the owner.") ?? "", /^Its holder started a CI check .* In its own words: “Noted by/);
    assert.match(background("a-later-kind") ?? "", /^Its holder started something that finishes by itself and waits for it until about /);
    assert.match(waiting("background") ?? "", /^Its holder started something that finishes by itself and waits for it\. /);
    // The same for as long as a review may stay open: confirming it is the owner's way out.
    const late = told(s, data, "reset", listed("completion-waiting", "turn-open"));
    assert.deepEqual([s.label(late, "reset"), s.needsOf(late, "reset")], ["Yours to confirm", ["confirm"]]);
    assert.deepEqual(whyYours(late, s.task(late, "reset")), [
      "A review approved it, and it has waited long to complete by itself: a turn of one of its sessions hasn't ended. Look at the work and confirm it. Or leave it: it completes once that has changed.",
    ]);
    // One that comes after a task that isn't done any more can't be confirmed: that is said where the button would be.
    const after = { ...s.task(late, "reset"), dependencies: [s.id("stay")] };
    assert.equal(confirmWaits(late, after), null);
    assert.equal(
      confirmWaits(told(s, data, "reset", { can: ["decline"] }), after),
      "It can't be confirmed before “Keep people signed in” is done. You can still decline.",
    );
    // They needn't wait that long. Their first press finds that its folder can't be looked at, and the page then says so.
    const first = await act(taskActs(data, s.task(data, "reset")).find((a) => a.act === "confirm")!.action, "");
    assert.match(first.ok ? "" : first.message, /^Not confirmed\. .*changed since the page showed it\. Look again/);
    data = await s.page();
    assert.deepEqual(foundLines(data, s.task(data, "reset")), ["A folder its sessions worked in couldn't be looked at, so what changed there isn't known."]);
    await s.press(data, "reset", "confirm");
    // The next one isn't offered either before its session's folder can be looked at.
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.label(data, "stay")], ["Done", "Waits for its session"]);
    assert.equal(waitsAs(data, s.task(data, "stay")), "It is offered once its session's folders have been looked at.");
    s.world.looks(true);
    s.world.claims.sweep();
    await s.world.settled();
    data = await s.page();
    assert.equal(s.label(data, "stay"), "Offered");
  } finally {
    await s.world.stop();
  }
});

test("everything the engine lists a task for has the page's own words, and a control that settles it wherever one does", async () => {
  // Read from the engine's own module, so a reason it gains without words here is found.
  const source = readFileSync("src/team-work.ts", "utf8");
  const reasons = [...new Set([...source.matchAll(/\bnow\("([\w-]+)"/g)].map((m) => m[1]))];
  assert.ok(reasons.length >= 10, reasons.join());
  const s = await started("every-word", one());
  try {
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    const data = await s.page();
    const nowhere = "Agent Connector does nothing more with it by itself.";
    for (const reason of [
      ...reasons,
      "session-unread",
      "folder-unread",
      "turn-quiet",
      "waits-in-circle",
      "dependency-cancelled",
      "offer-declined",
      "offer-expired",
      "claim-released",
      "claim-lapsed",
      "claim-revoked",
    ]) {
      if (/^task-/.test(reason)) continue; // What the owner did themselves: asideAs, and its own card for an edit.
      const as = told(s, data, "reset", listed(reason, reason === "stalled" ? "work-open" : null));
      const task = {
        ...s.task(as, "reset"),
        blocker: "It needs a key.",
        column: reason === "worker-blocked" ? ("blocked" as const) : s.task(as, "reset").column,
      };
      const kinds = s.needsOf({ ...as, tasks: [task] }, "reset");
      const says = [stoppedAs(as, task)?.says, ...whyYours(as, task), kinds.includes("blocker") ? blockedAs(as, task) : null].filter(Boolean).join(" ");
      assert.ok(kinds.length === 1 && says && !says.includes(nowhere) && !says.includes(reason), `${reason}: ${kinds} ${says}`);
    }
    // Neither ends by offering it again, so that is neither said nor offered beside them.
    for (const reason of ["session-unread", "folder-unread"]) {
      const as = told(s, data, "reset", { ...listed(reason), can: ["offer-again"] });
      const stop = stoppedAs(as, s.task(as, "reset"))!;
      assert.deepEqual(stop.settles, []);
      assert.match(stop.says, /It is offered by itself once .* You can also name another session\.$/);
      assert.ok(!(await drawn(as)).needs.includes("Offer it again"), reason);
    }
    // Where the engine says what stopped the look, the owner reads that, with the folder and what to do about it.
    const folder = { code: "too-many-entries" as const, limit: 100_000, nested: 310, most: { path: "reports", entries: 16_109 }, folder: "C:\\work\\project" };
    const full = told(s, data, "reset", { ...listed("folder-unread"), folder, can: ["offer-again", "name-worker"] });
    const stop = stoppedAs(full, s.task(full, "reset"))!;
    assert.deepEqual(
      [stop.label, stop.settles, s.label(full, "reset")],
      ["Its folder holds too much to look through", [], "Its folder holds too much to look through"],
    );
    assert.match(
      stop.says,
      /It couldn't: C:\\work\\project holds more than 100,000 files and folders, .* most is under reports \(16,109\)\. Move what fills the folder out of it, or open a session for this task in a checkout of its own, such as a new Git worktree, and name that session here\. The task is offered by itself once the folder can be looked at\.$/,
    );
    const shown = (await drawn(full)).needs;
    assert.ok(shown.includes("holds more than 100,000 files and folders") && shown.includes("new Git worktree") && !shown.includes("Offer it again"), shown);
    // Before it is listed, the same is said beside what it waits for.
    const early = told(s, data, "reset", {
      waits: "folder-unread",
      folder: { code: "unreadable", path: "reports/locked", error: "EPERM", folder: "C:\\work\\project" },
    });
    assert.match(
      waitsAs(early, s.task(early, "reset"))!,
      /^It is offered once its session's folders have been looked at\. The last look couldn't be made: reports\/locked in C:\\work\\project couldn't be read \(EPERM\)\. Check that it is there/,
    );
    // The task that depends in a circle. The engine names its record as what settles it, and nothing was set aside there.
    const circle = told(s, data, "reset", { ...listed("waits-in-circle"), can: ["name-worker", "offer-again", "edit-task"] });
    assert.equal(asideAs(circle, s.task(circle, "reset")), null);
    assert.deepEqual([s.needsOf(circle, "reset"), s.label(circle, "reset")], [["stopped"], "Tasks wait for each other"]);
    const card = (await drawn(circle)).needs;
    assert.match(
      card,
      /It comes after a task whose worker waits for this one, so neither can go on\. Answer that worker in its conversation, or open this task in Plan/,
    );
    assert.ok(card.includes("Open in Plan") && !card.includes("Offer it again"), card);
    for (const last of ["access-revoked", "needs-role", "not-separate", "separation-unknown", "scope-unavailable", "no-tool"]) {
      const says = whyYours(told(s, data, "reset", listed("reviewer-cannot-review", last)), s.task(data, "reset")).join(" ");
      assert.ok(
        /^Claude Code · Docs and reviews|^How Claude Code|^Its task|^This task/.test(says) && !/can't take this review now\./.test(says),
        `${last}: ${says}`,
      );
    }
  } finally {
    await s.world.stop();
  }
});

test("what was found in a folder names a session only where its turn covers it, and never says that a session did what was only around its turn", async () => {
  const s = await started("around", one());
  try {
    const data = await s.page();
    const files = [{ path: "db/migrations/0008.sql", status: "A", concern: "migrations" }];
    const said = (f: Partial<TeamFinding>) =>
      foundLines(told(s, data, "reset", { found: [{ reason: "unassessed", why: "files", session: null, files: [], ...f }] }), s.task(data, "reset"))[0];
    const auth = s.world.keyOf("auth");
    const claim = data.taskStates![s.id("reset")].claim;
    assert.equal(claim, null);
    const before = " It had this task before, or was offered it.";
    assert.equal(said({ files }), "Someone working in this task's folder changed db/migrations/0008.sql (migrations).");
    assert.equal(said({ files, session: auth }), "Codex · Auth changed db/migrations/0008.sql (migrations)." + before);
    assert.equal(
      said({ files, session: auth, around: true }),
      "Around a turn of Codex · Auth, someone changed db/migrations/0008.sql (migrations). Whether that turn did it isn't known." + before,
    );
    assert.equal(said({ why: "folder-gap" }), "Something changed in this task's folder between two looks at it, and what can't be told.");
    assert.equal(said({ why: "folder-unread" }), "A folder its sessions worked in couldn't be looked at, so what changed there isn't known.");
    assert.equal(said({ why: "task-moved" }), "The task was in another project for a time, and what was done with it there isn't known.");
    assert.equal(said({ why: "no-record", session: auth }), "The log of Codex · Auth shows work that no recorded turn holds." + before);
    // Found by the look right after its completion: the same words, on the card of a change found late.
    const late = told(s, data, "reset", { needsOwner: ["late-change"], found: [{ reason: "late-change", why: "files", session: null, files }], late: null });
    assert.deepEqual(foundLines(late, s.task(late, "reset")), ["Someone working in this task's folder changed db/migrations/0008.sql (migrations)."]);
  } finally {
    await s.world.stop();
  }
});

// ---- what the page says of a task, held to what docs/team.md says of it ----

/** The owner's own edit of a run's task, approved as it then stands. */
function edited(s: Awaited<ReturnType<typeof started>>, key: string, change: Record<string, unknown>) {
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.world.state.task(s.id(key))!;
  s.world.runs.approveTask(s.id(key), s.world.state.update({ ...input, ...change }, revision).revision);
}

test('a task that comes after a cancelled one outside the run is under "Needs you", with what settles it', async () => {
  // docs/team.md: "An open run always has something an agent can do, something here for the owner, or a wait that needs nobody".
  const s = await started("audit-outside", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs"), dependencies: ["reset"] }),
  ]);
  try {
    s.world.task("outside", "Outside this run");
    edited(s, "stay", { dependencies: [s.id("reset"), "outside"] });
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.world.state.task("outside")!;
    s.world.state.update({ ...input, status: "cancelled" }, revision);
    for (let i = 0; i < 3; i++) await s.world.housekeeping();
    const data = await s.page();
    assert.deepEqual([data.run?.state, s.label(data, "stay"), s.needsOf(data, "stay")], ["running", "Comes after a cancelled task", ["stopped"]]);
    const waiting = workspace(await s.board(), [], [], s.world.streams.snapshot()).taskById(s.id("stay"));
    assert.equal(planBlocked(waiting), true);
    assert.match(planStatus(waiting), /cancelled task/);
    assert.notEqual(pageState(data), "nothing", JSON.stringify(notices(data).map((n) => n.text)));
    assert.equal(needs(data, null).length, 1);
    // The engine names its record as what settles it, and the owner set nothing aside there.
    assert.equal(asideAs(data, s.task(data, "stay")), null);
    const card = (await drawn(data)).needs;
    assert.match(card, /It comes after a task that was cancelled, so it can't be finished as it is\. Open this task in Plan and change what it comes after/);
    assert.ok(card.includes("Open in Plan") && !card.includes("Offer it again"), card);
  } finally {
    await s.world.stop();
  }
});

test("accepting a late change of a task that was reopened says that its review can then complete it, not that it stays done", async () => {
  // docs/team.md: "Each control that clears a mark ... says beside it what is left: "you will still confirm it, ...", or that its review can then complete it."
  const s = await started("audit-late", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs") }),
  ]);
  try {
    const round = async () => {
      const at = Date.now();
      await s.propose("auth", "reset", await s.accept("auth", "reset"));
      await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
      await s.review("reset", "approved");
      return at;
    };
    await s.world.turn("auth", (await round()) + 1, "finished", [{ path: "src/late.ts", status: "M" }]);
    await s.world.housekeeping();
    assert.deepEqual(s.needsOf(await s.page(), "reset"), ["late"]);
    edited(s, "reset", { status: "open" });
    await s.world.settled();
    await s.press(await s.page(), "reset", "offer-again");
    await round();
    await s.world.housekeeping();
    const data = await s.page();
    const accept = taskActs(data, s.task(data, "reset")).find((a) => a.act === "clear-mark:late-change")!;
    assert.equal(s.world.state.task(s.id("reset"))!.status, "open");
    await s.press(data, "reset", "clear-mark:late-change");
    await s.world.housekeeping();
    assert.equal(s.world.state.task(s.id("reset"))!.status, "done", "that press completed it");
    assert.equal(accept.leaves, "its review can then complete it.");
  } finally {
    await s.world.stop();
  }
});

test("a role for a reviewer whose session is closed isn't offered, as the engine refuses it, and what comes first is said", async () => {
  // docs/team.md: "`can`: what the owner can do now, each let through as things stand".
  const s = await started("audit-role", one(), { reviewer: false });
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    s.world.close("docs");
    const data = await s.page();
    const give = taskActs(data, s.task(data, "reset")).find((a) => a.act === "give-role");
    assert.equal(give, undefined);
    assert.match(
      whyYours(data, s.task(data, "reset")).join(" "),
      /hasn't the role to review here, .* Open its session to give it that role, name another reviewer/,
    );
    // Whether it is open can't be told: it is offered, and the engine says so where it isn't.
    const unknown = { ...data, sessions: data.sessions.map((x) => (x.session === s.world.keyOf("docs") ? { ...x, open: null } : x)) };
    const asked = taskActs(unknown, s.task(unknown, "reset")).find((a) => a.act === "give-role")!;
    assert.equal((await act(asked.action, "")).ok, false);
  } finally {
    await s.world.stop();
  }
});

test("work that is the owner's to confirm, and can't be before a reopened task outside the run is done, says so", async () => {
  // docs/team.md, "What the owner is asked": work with no reviewer is settled by "Confirm it's done" or "Decline it". Where
  // it can't be confirmed yet the page says what comes first, but only for a task of the run.
  const s = await started("audit-reopened", (key) => [planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: null })]);
  try {
    s.world.task("outside", "Outside this run");
    const outside = (change: Record<string, unknown>) => {
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.world.state.task("outside")!;
      s.world.state.update({ ...input, ...change }, revision);
    };
    outside({ status: "done", evidence: [{ label: "check", ref: "by hand" }] });
    edited(s, "reset", { dependencies: ["outside"] });
    await s.world.settled();
    await s.press(await s.page(), "reset", "offer-again");
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    outside({ status: "open" });
    const data = await s.page();
    const task = s.task(data, "reset");
    assert.deepEqual(s.needsOf(data, "reset"), ["confirm"]);
    assert.deepEqual(whyYours(data, task), ["Nobody is named to review it. Name a reviewer."]);
    assert.ok(!taskActs(data, task).some((a) => a.act === "confirm"));
    assert.equal(confirmWaits(data, task), "It can't be confirmed before a task outside this run that it comes after is done. You can still decline.");
    // With no room for its evidence there is no confirming it either, and that is said where nothing else says it.
    const full = told(s, data, "reset", { proposal: { ...data.taskStates![s.id("reset")].proposal!, confirmNeeds: "evidence-full" } });
    assert.match(confirmWaits(full, task)!, /^Confirming needs room on the task for all of its evidence, and it has none: decline it, /);
    const ruled = told(s, full, "reset", { listed: { id: null, reason: "rule-cannot-complete", at: 1, last: "evidence-full" } });
    assert.equal(confirmWaits(ruled, task), null);
    const over = { ...full, run: { ...full.run!, state: "ended" as const } };
    assert.match(
      whyYours(over, { ...task, proposal: { ...task.proposal!, confirmable: false } })[0],
      /no room for all of its evidence, so decline it in Plan\.$/,
    );
  } finally {
    await s.world.stop();
  }
});

// ---- what stands still until the owner acts is under "Needs you" ----

/** Every control a part draws, by its words. */
const controls = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1].replace(/<[^>]+>/g, ""));

test("a wake-up that waits for a closed session, or one without its tools, is under Needs you with the control that opens its conversation", async () => {
  // ADR 0007, "Wake-ups": "A closed session is not opened. The wake-up waits and the page offers to open its conversation".
  const s = await started("closed", one());
  try {
    await s.world.wake();
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    s.world.close("docs");
    for (let i = 0; i < 3; i++) await s.world.housekeeping();
    await s.world.wake();
    let data = await s.page();
    assert.equal(wakeRows(data).find((r) => r.label === "Claude Code · Docs and reviews")?.value, "Its session is closed");
    const [card, ...more] = needs(data, null);
    assert.deepEqual([card.kind, card.workstream, more], ["session", s.task(data, "reset").workstream, []]);
    const drawnCard = (await drawn(data)).needs;
    assert.match(
      drawnCard,
      /Claude Code · Docs and reviews is closed\. A wake-up about work ready for review waits for it\. Agent Connector doesn't open a closed session: open it in its agent, or name another session in its task\./,
    );
    assert.deepEqual(controls(drawnCard), ["Open its conversation", "View task and rubric"]);
    // Tools its client hasn't loaded, and something that kept it waiting for long. A moment of that is nobody's to act on.
    const held = (hold: string, minutes = 0) => ({
      ...data,
      at: data.at + minutes * 60_000,
      wakes: data.wakes!.map((w) => (w.hold === "closed" ? { ...w, hold: hold as never } : w)),
    });
    const said = async (d: TeamPageData) => (await drawn(d)).needs;
    assert.match(
      await said(held("not-ready")),
      /is open without them\. .* Start that session again in its agent, so that its client loads them\. Or name another session/,
    );
    assert.deepEqual([needs(held("not-permitted"), null), needs(held("not-permitted", 11), null).map((n) => n.kind)], [[], ["session"]]);
    assert.match(
      await said(held("not-permitted", 11)),
      /hasn't been sent a wake-up .* for some time\. .* It is tried again by itself\. Look at that session in its agent/,
    );
    for (const hold of ["busy", "folder-busy", "outstanding", "paused", "billing"]) assert.deepEqual(needs(held(hold, 60), null), [], hold);
    // Back, it is woken, and nothing waits for the owner.
    s.world.open("docs");
    await s.world.wake();
    data = await s.page();
    assert.deepEqual([needs(data, null), s.world.woken.at(-1)?.to], [[], "docs"]);
  } finally {
    await s.world.stop();
  }
});

test("a leader that waits says what holds it, and is never called ready then", async () => {
  const s = await started("held-leader", one());
  try {
    s.world.runs.stop(s.run.id);
    s.world.runs.start(s.world.project, { goal: "The next thing.", leader: s.leader });
    await s.world.wake();
    const data = await s.page();
    const wake = data.wakes!.find((w) => w.recipient === s.world.keyOf("lead"))!;
    const as = (hold: string) => ({ ...data, wakes: [{ ...wake, state: "waiting" as const, hold: hold as never }] });
    const state = (hold: string) => leaderState(as(hold));
    assert.deepEqual(
      [state("not-ready").label, state("not-ready").note],
      [
        "Tools not loaded",
        "A wake-up asking for a plan waits. Its session hasn't loaded the task tools yet. Start that session again in its agent, so that its client loads them.",
      ],
    );
    assert.match((await drawn(as("not-ready"))).leader, /Tools not loaded.*Open its conversation/);
    for (const hold of ["billing", "not-permitted", "closed"]) assert.deepEqual([state(hold).state, state(hold).tone], ["held", "warning"], hold);
    // What passes by itself is in Run status, and an answered one holds nothing.
    for (const hold of ["busy", "grouping", "paused"]) assert.equal(state(hold).state, "ready", hold);
    assert.equal(leaderState(data).state, "ready");
  } finally {
    await s.world.stop();
  }
});

test("a session whose client isn't given the tool to propose a plan isn't offered as leader, and one that lost it is said to be unable at once", async () => {
  const s = await started("planless", one());
  try {
    // With its plan approved, the run needs none from whoever leads it.
    s.world.lacks("claude", "propose_plan");
    let data = await s.page();
    assert.deepEqual([data.planless, data.planBlocked, needs(data, null), leaderState(data).state], [["claude"], null, [], "ready"]);
    s.world.runs.stop(s.run.id);
    const why = /^Claude Code sessions aren't given the tool that proposes a plan, so none of them can lead a run that needs one\./;
    // Before a run: its leader is left out of the form with the reason, and choosing another such session says it too.
    data = await s.page();
    assert.deepEqual([startLeaders(data).leaders, startLeaders(data).why], [[], "A run needs a leader. Choose another under Leader first."]);
    assert.match(startLeaders(data).without ?? "", why);
    assert.deepEqual([leaderState(data).state, why.test(leaderState(data).note ?? "")], ["planless", true]);
    const other = leaderChange(data, s.world.keyOf("docs"));
    assert.ok(other?.label === null && why.test(other.why), JSON.stringify(other));
    const { status, leader } = await drawn(data);
    assert.match(status, why.source.startsWith("^") ? new RegExp(why.source.slice(1)) : why);
    assert.match(leader, /Can't plan/);
    const start = { to: "runs" as const, change: { action: "start" as const, project: s.world.project, goal: "Again.", leader: s.leader, turnLimit: 5 } };
    const refused = await act(start, "");
    assert.ok(!refused.ok && /isn't given the tool that proposes a plan.* Choose another leader\.$/.test(refused.message), JSON.stringify(refused));
    // It has the tool as the run starts, and loses it while the run waits for its plan.
    s.world.lacks("claude");
    data = await s.page();
    assert.deepEqual([startLeaders(data).without, leaderState(data).state, data.planless], [null, "ready", []]);
    assert.deepEqual(await act(start, ""), { ok: true });
    assert.deepEqual(
      notices(await s.page()).map((n) => n.id),
      ["needs-plan"],
    );
    s.world.lacks("claude", "propose_plan");
    data = await s.page();
    assert.deepEqual(
      [needs(data, null).map((n) => n.kind), notices(data).map((n) => n.id), leaderState(data).state],
      [["leading"], [], "planless"],
      "it isn't said to be asked for one",
    );
    const card = (await drawn(data)).needs;
    assert.match(
      card,
      /Choose another leader.*Can't plan.*Lead the login work\. This run needs a plan, and its leader's client isn't given the tool that proposes one now/,
    );
    assert.deepEqual(controls(card), ["Choose another leader"], "appointing it again would change nothing");
    // One of another agent takes the run over, by the request the page makes.
    assert.ok(leaderChange(data, s.world.keyOf("docs"))?.label === null);
    const auth = leaderChange(data, s.world.keyOf("auth"))!;
    assert.ok(auth.label !== null);
    assert.deepEqual(await act(auth.action, ""), { ok: true });
    data = await s.page();
    assert.deepEqual([data.leader?.session, needs(data, null), notices(data).map((n) => n.id)], [s.world.keyOf("auth"), [], ["needs-plan"]]);
  } finally {
    await s.world.stop();
  }
});

test("a task offered to a session that can't take it is the owner's to give to another, until that session can", async () => {
  const s = await started("cannot-claim", one());
  try {
    s.world.lacks("codex", "claim_task");
    let data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.needsOf(data, "reset")], ["Can't be taken", ["stopped"]]);
    const says = (last: string) => stoppedAs(told(s, data, "reset", listed("worker-cannot-claim", last)), s.task(data, "reset"))!.says;
    assert.equal(
      says("no-tool"),
      "It was offered to Codex · Auth, which isn't given the tool to claim it with. In this task, name a session of another agent to do it.",
    );
    assert.equal(says("a-later-reason"), "It was offered to Codex · Auth, which can't claim it now. In this task, name another session to do it.");
    s.world.lacks("codex");
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), needs(data, null)], ["Offered", []], "the offer still stands");
    s.world.lacks("codex", "claim_task");
    s.world.runs.setAgent(s.id("reset"), s.world.keyOf("docs"));
    await s.world.settled();
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), needs(data, null), data.taskStates![s.id("reset")].offer?.to], ["Offered", [], s.world.keyOf("docs")]);
  } finally {
    await s.world.stop();
  }
});

test("a wake-up an earlier run sent, which holds this run's, is in Run status with whose it is until it is finished", async () => {
  // ADR 0007, "Sent at most once": an uncertain one "is shown to the owner, and so is every other one that isn't finished,
  // however many newer ones there are".
  const s = await started("earlier-wake", one());
  try {
    await s.world.wake();
    const sent = s.world.wakes.list().find((w) => w.recipient === s.world.keyOf("auth"))!;
    assert.equal(sent.state, "sent");
    s.world.runs.stop(s.run.id);
    const run = s.world.runs.start(s.world.project, { goal: "The next thing.", leader: s.leader });
    await s.world.propose("lead", {
      workstream: { create: { name: "Next", purpose: "" } },
      tasks: [planTask("next", "Do the next thing", { agent: s.world.keyOf("auth"), reviewer: s.world.keyOf("docs") })],
    });
    const plan = s.world.plans.waitingFor(run.id)!;
    await s.world.claims.readWaiting(s.world.plans.named(plan.id));
    s.world.plans.approve(plan.id, plan.revision);
    await s.world.settled();
    await s.world.wake();
    const rows = async () =>
      wakeRows(await s.page())
        .filter((r) => r.label === "Codex · Auth")
        .map((r) => [r.value, /Earlier run “Get login stable\.”, started .* Later wake-ups to this session wait until it reads its tasks/.test(r.note)]);
    assert.deepEqual(await rows(), [
      ["An earlier wake-up to this session hasn't settled", false],
      ["Sent, not read yet", true],
    ]);
    assert.deepEqual(needs(await s.page(), null), [], "it is on its way, so there is nothing to dismiss");
    // It reads its tasks: that one is over, and this run's goes.
    await s.world.call("auth", "list_tasks");
    await s.world.wake();
    assert.ok((await rows()).every(([, earlier]) => !earlier));
    assert.deepEqual((await s.page()).earlierWakes, []);
  } finally {
    await s.world.stop();
  }
});

test("the card for sessions that wait on each other says what to do and opens each one's conversation, also where none of their tasks is the run's", async () => {
  const s = await started("loop-card", one());
  try {
    s.world.task("pages", "Move the help pages");
    s.world.task("texts", "Translate the texts");
    const claims = { mobile: await s.world.claim("mobile", "pages"), docs: await s.world.claim("docs", "texts") };
    await s.world.call("mobile", "report_progress", { claim: claims.mobile, progress: "blocked", blocker: "Needs the texts.", blockedOn: "texts" });
    await s.world.call("docs", "report_progress", { claim: claims.docs, progress: "blocked", blocker: "Needs the pages.", blockedOn: "pages" });
    const data = await s.page();
    assert.deepEqual(
      needs(data, null).map((n) => n.kind),
      ["loop"],
    );
    const card = (await drawn(data)).needs;
    assert.match(card, /Tell one of them in its own conversation how to go on without the others\./);
    // One beside each sentence, of one length however long the session's title is, with its name for a screen reader.
    assert.deepEqual(controls(card), ["Open its conversation", "Open its conversation"]);
    assert.deepEqual([...card.matchAll(/aria-label="(Open its conversation: [^"]+)"/g)].map((m) => m[1]).sort(), [
      "Open its conversation: Claude Code · Docs and reviews",
      "Open its conversation: Codex · Mobile",
    ]);
  } finally {
    await s.world.stop();
  }
});

test("accepting a late change says what is left of the task as it stands: done, or cancelled since", async () => {
  const s = await started("late-cancelled", (key) => [
    planTask("reset", "Fix the reset email", { agent: key("auth"), reviewer: key("docs") }),
    planTask("stay", "Keep people signed in", { agent: key("mobile"), reviewer: key("docs") }),
  ]);
  try {
    const at = Date.now();
    await s.propose("auth", "reset", await s.accept("auth", "reset"));
    await s.world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await s.review("reset", "approved");
    await s.world.turn("auth", at + 1, "finished", [{ path: "src/late.ts", status: "M" }]);
    await s.world.housekeeping();
    const leaves = async () => {
      const data = await s.page();
      return taskActs(data, s.task(data, "reset")).find((a) => a.act === "clear-mark:late-change")?.leaves;
    };
    assert.deepEqual([s.needsOf(await s.page(), "reset"), await leaves()], [["late"], "the task stays done."]);
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.world.state.task(s.id("reset"))!;
    s.world.state.update({ ...input, status: "cancelled" }, revision);
    await s.world.settled();
    assert.equal(await leaves(), "the task stays cancelled.");
    s.world.runs.stop(s.run.id);
    assert.equal(await leaves(), "the task stays cancelled.");
    const view = workspace(await s.board(), [], [], s.world.streams.snapshot());
    const cancelled = view.taskById(s.id("reset"));
    assert.ok(planNeedsOwner(cancelled));
    assert.equal(view.settled(cancelled.stream), false, "an ended run's late change survives cancellation");
  } finally {
    await s.world.stop();
  }
});
