// The Team page's tasks and wake-ups on the engine's own answers (docs/team.md, "The Team page"): each reason a run's
// task can wait for the owner, in one sentence, with a control that settles it; and each wake-up, with why it waits.
// Every state here is made by the engine from what a session or the owner did. No agent runs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Board, NeedsOwnerReason, PlanTask, TeamTaskView } from "../src/api-types.ts";
import { api } from "../web/src/api.ts";
import { composeTeam, type TeamContext } from "../web/src/team-compose.ts";
import type { TeamAction, TeamAnswers, TeamPageData } from "../web/src/team-contract.ts";
import { act, loadTeam } from "../web/src/team-source.ts";
import {
  absentParts,
  approvalText,
  asideAs,
  canReassign,
  changedText,
  criterionSaid,
  earlierVerdicts,
  foundLines,
  fromRun,
  inEarlier,
  leaderLabel,
  messagingOff,
  leaderChange,
  needs,
  notices,
  pageState,
  stoppedAs,
  streamRows,
  taskActs,
  taskState,
  turnsCounted,
  updateText,
  wakeRows,
  whyYours,
} from "../web/src/team-view.ts";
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
    return composeTeam(earlier.answers ?? (await answers()), {
      project: world.project,
      board: earlier.board ?? (await board()),
      sessions: (await api.sessions()).map((s) => ({ key: s.key, agent: s.agent, title: s.title, state: s.state, working: false })),
      placed: new Map(world.streams.snapshot().tasks.map((t) => [t.task, t.workstream])),
      requests: earlier.requests ?? [],
      agentName: (id) => ({ claude: "Claude Code", codex: "Codex" })[id] ?? id,
    });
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
  const review = async (key: string, verdict: "approved" | "changes-requested") => {
    const designation = (await world.call("docs", "list_tasks")).designations[0].id;
    const taken = await world.call("docs", "review_task", { designation, proposal: (await page()).taskStates![id(key)].proposal!.id });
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
    assert.deepEqual([s.label(data, "reset"), s.task(data, "reset").holder, needs(data, null)], ["Working", s.world.keyOf("auth"), []]);
    await s.propose("auth", "reset", claim);
    data = await s.page();
    // A review that is on its way is not the owner's to do.
    assert.deepEqual([s.label(data, "reset"), whyYours(data, s.task(data, "reset")), needs(data, null)], ["In review", [], []]);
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
    const proposal = data.taskStates![s.id("stay")].proposal!.id;
    assert.deepEqual(await s.press(data, "stay", "confirm"), [posted("/api/v1/working-state/proposals", { action: "confirm", proposal })]);
    data = await s.page();
    assert.deepEqual([s.label(data, "reset"), s.label(data, "stay")], ["Done, after its review", "Done"]);
    assert.equal(data.run?.state, "ended");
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
    const proposal = data.taskStates![partly.id("reset")].proposal!.id;
    partly.world.claims.setSettings(partly.world.project, { acceptance: "owner-after-review" });
    partly.world.claims.removeDesignation((await partly.world.call("docs", "list_tasks")).designations[0].id);
    await act({ to: "proposal", proposal, decision: "decline" }, "");
    const late = await act({ to: "proposal", proposal, decision: "confirm" }, "");
    assert.ok(!late.ok && /^Not confirmed\./.test(late.message), JSON.stringify(late));
  } finally {
    await partly.world.stop();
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

test("an uncertain wake-up of a run that ended is the owner's to dismiss where it holds this run's", async () => {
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
    // Where it holds nothing of the run shown, the page doesn't ask about it.
    await again("Other work", "mobile");
    assert.deepEqual(uncertain(await s.page()), []);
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
    assert.deepEqual([tidy(data).reviewerMay, taskState(data, tidy(data)).label], [false, "Yours to confirm"]);
    assert.match(
      whyYours(data, tidy(data)).join(" "),
      /Docs and reviews hasn't the role to review in Login fixes.*Give it that role in the workstream's details/,
    );
    await s.world.scoped("docs", ROLE.review, lane);
    assert.ok(await listed());
    data = await s.page();
    assert.deepEqual([tidy(data).reviewerMay, taskState(data, tidy(data)).label, needs(data, null)], [true, "In review", []]);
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
    await s.propose("auth", "reset", await s.accept("auth", "reset"), "not-applicable");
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
      assert.match(asideAs(data, s.task(data, "reset"))!.says, says);
      assert.equal(stoppedAs(data, s.task(data, "reset")), null);
      if (label === "Cancelled") {
        const stop = taskActs(data, s.task(data, "reset"))[0];
        assert.ok(stop.danger && /can't be started again/.test(stop.question ?? ""), "asked first");
        assert.deepEqual(await s.press(data, "reset", "stop-run"), [posted(RUNS, { action: "stop", run: s.run.id })]);
        data = await s.page();
        assert.deepEqual([data.run?.state, s.label(data, "reset"), needs(data, null)], ["ended", "Cancelled", []]);
      } else {
        // Set back as it was: it is another revision, so what is left is to approve it.
        edit(s, "reset", { status: "open", blocker: null, project: s.world.project });
        data = await s.page();
        assert.deepEqual(
          [s.label(data, "reset"), s.needsOf(data, "reset"), acts().includes("approve-task")],
          ["Changed after approval", ["changed"], true],
          label,
        );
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
    assert.deepEqual(
      [data.run?.state, s.label(data, "stay"), s.label(data, "reset"), s.needsOf(data, "reset"), s.needsOf(data, "stay")],
      ["running", "Done, after its review", "Done, changed after approval", ["changed"], []],
    );
    assert.match(changedText(data, s.task(data, "reset")), /It is done, but the run can't end until you approve it as it now stands\.$/);
    await s.press(data, "reset", "approve-task");
    data = await s.page();
    assert.deepEqual([data.run?.state, needs(data, null)], ["ended", []]);
  } finally {
    await s.world.stop();
  }
});

test("an approval that can never complete its task says why, and what does", async () => {
  // Proposed without a report.
  const bare = await started("bare", one());
  try {
    const claim = await bare.accept("auth", "reset");
    await bare.world.call("auth", "report_progress", { claim, proposal: { revision: 1, evidence: [{ label: "tests", ref: "npm test" }] } });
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
    s.world.db.prepare("INSERT INTO turn_logs_read(session, at) VALUES (?, ?)").run(s.world.keyOf("mobile"), Date.now() + 60_000);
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
  const links = { openTask() {}, inPlan: () => true, seeTask() {}, seePlan() {}, seeLeader() {}, openMessaging() {} };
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
