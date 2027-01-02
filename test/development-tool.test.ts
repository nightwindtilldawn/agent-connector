// The agents' one tool (src/development/tool.ts): what a session gets of its own branches and of others', what the one
// that leads gets, and that nothing is offered where the owner hasn't let agents take part.
import assert from "node:assert/strict";
import { test } from "node:test";
import { developmentTool } from "../src/development/tool.ts";
import { KEPT_MS, tidyDevelopment } from "../src/development/schema.ts";
import type { EngineSender } from "../src/messaging/messenger.ts";
import { ending, lines, Repo } from "./development-repo.ts";
import { development, engineOn, journaled } from "./development-world.ts";
import { tempDir } from "./temp-dir.ts";

const [ALPHA, BETA, GAMMA, LEAD] = ["claude:alpha", "codex:beta", "claude:gamma", "claude:lead"];

function tools(
  t: { after(fn: () => void): void },
  settings = {},
  reaches?: (designation: string, task: string) => boolean,
  send?: EngineSender,
  placed?: (folder: string) => string | null,
) {
  const w = development(t, { settings, reaches, send, placed });
  const refused: string[] = [];
  const tool = developmentTool(w.development, (call, why) => refused.push(`${(call.principal as { sessionId: string }).sessionId}: ${why}`));
  const call = async (key: string, args: Record<string, unknown>) => {
    const { principal, integration } = w.caller(key);
    return (await tool.run({ principal, integration, idempotencyKey: "r", args } as never)) as any;
  };
  return { w, tool, call, refused };
}

/** A messenger that hands over at once, and notes what became of each message. `meanwhile`: what happens at a moment of it. */
function messenger() {
  const went: Array<[string, string]> = [];
  const meanwhile: { asked?: (who: string) => unknown; accepted?: (who: string) => unknown; left?: (who: string) => unknown; folder?: string } = {};
  const send: EngineSender = async (notice) => {
    const who = `${notice.to.agent}:${notice.to.sessionId}`;
    await meanwhile.asked?.(who);
    const held = notice.before!();
    if (held) {
      went.push([who, held]);
      return { heldBack: held, reason: held };
    }
    notice.accepted!(`m-${who}`);
    await meanwhile.accepted?.(who);
    const last = notice.lastLook!({ folderNow: () => meanwhile.folder ?? null });
    went.push([who, last ?? "handed over"]);
    if (!last) await meanwhile.left?.(who);
    return { id: `m-${who}`, state: last ? "failed" : "accepted" };
  };
  return { went, meanwhile, send };
}

test("a session reads what concerns its own branches, and the one that leads reads all of it", async (t) => {
  const { w, call } = tools(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  w.repo.branch("three", { "docs/one.md": "three\n" });
  await w.look();
  const mine = await call(ALPHA, { action: "register", branch: "one", pull: 7 });
  assert.deepEqual([mine.ok, mine.branch.session, mine.branch.attribution, mine.branch.pull], [true, ALPHA, "registered", 7]);
  await call(BETA, { action: "register", branch: "two" });
  await call(GAMMA, { action: "register", branch: "three", needs: ["one"] });
  w.leads(LEAD);
  await w.look();
  const alpha = await call(ALPHA, { action: "status" });
  assert.deepEqual(
    alpha.branches.map((b: { branch: string }) => b.branch),
    ["one"],
  );
  assert.deepEqual(alpha.meets[0].branches.sort(), ["one", "two"]);
  assert.deepEqual([alpha.meets[0].kind, alpha.meets[0].paths[0].path, alpha.meets[0].sessions.sort()], ["conflict", "src/a.txt", [ALPHA, BETA].sort()]);
  assert.match(alpha.news[0].next, /order\.first/);
  assert.deepEqual((await call(ALPHA, { action: "status" })).news, [], "what is new is told once");
  const gamma = await call(GAMMA, { action: "status" });
  assert.deepEqual([gamma.meets, gamma.news], [[], []], "nobody is told of what doesn't concern them");
  const lead = await call(LEAD, { action: "status" });
  assert.deepEqual([lead.leads, lead.branches.length, lead.meets.length, lead.news[0].kind], [true, 3, 1, "conflict"]);
});

// Team can name a leader for one workstream, and a stand-in for one run (schema 51). Neither leads the project.
test("a session that leads a part of the project hears of that part, and combines only what it leads", async (t) => {
  const { w, call } = tools(t, {}, (designation, task) => designation === `leads-${LEAD}` && task === "its-task");
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }), "src/b.txt": lines({ 5: "two" }) });
  w.repo.branch("three", { "src/b.txt": lines({ 5: "three" }) });
  await w.look();
  for (const [who, branch] of [
    [ALPHA, "one"],
    [BETA, "two"],
    [GAMMA, "three"],
  ] as const)
    await call(who, { action: "register", branch });
  w.db.prepare("UPDATE development_branches SET task = 'its-task' WHERE ref = 'one'").run();
  w.leads(LEAD, "a workstream");
  await w.look();
  const lead = await call(LEAD, { action: "status" });
  assert.deepEqual(
    [lead.leads, lead.branches.map((b: { branch: string }) => b.branch), lead.meets.map((m: { branches: string[] }) => m.branches.sort()), lead.news.length],
    [false, ["one"], [["one", "two"]], 1],
    "two and three conflict as well, which isn't its part",
  );
  const completes = async (who: string, branch: string) => assert.ok((await call(who, { action: "complete", branch, commit: w.repo.head(branch) })).ok);
  await completes(ALPHA, "one");
  await completes(BETA, "two");
  const start = async (who: string, ...branches: string[]) => {
    const said = await call(who, { action: "integrate", ...(branches.length && { branches }) });
    await w.integrations.settled(w.repo.path);
    return said.ok ? "started" : said.reason;
  };
  const refused = "Only the session that leads all of them integrates several branches. You can check your own.";
  const notIn = "Report your own branch complete first. It has to be one of those you combine.";
  assert.deepEqual(
    [await start(ALPHA, "two", "three"), await start(ALPHA, "three"), await start(GAMMA, "two", "three"), await start(ALPHA, "one")],
    [notIn, notIn, notIn, "started"],
    "a finished branch of one's own that isn't among them gives no say in them, and nor does an unfinished one",
  );
  await completes(GAMMA, "three");
  assert.deepEqual(
    [await start(LEAD), await start(LEAD, "one", "two"), await start(LEAD, "one"), await start(GAMMA, "one", "three"), await start(GAMMA, "two", "three")],
    [refused, refused, "started", refused, "started"],
    "where nobody leads any of them, whoever finished one may still start",
  );
  // What was combined concerns those whose branch is in it, and whoever leads one of them.
  const both = w.integrations.list(w.repo.path).find((v) => v.inputs.length === 2)!;
  assert.deepEqual([both.by, both.inputs.map((i) => i.ref).sort()], [GAMMA, ["three", "two"]]);
  const at = w.repo.branch("settled", null, "two");
  assert.throws(() => w.repo.git(["merge", "three"], at));
  const commit = w.repo.commit({ "src/b.txt": lines({ 5: "two and three" }) }, "Two and three", at);
  const proposal = { action: "resolve", integration: both.id, commit };
  assert.deepEqual([(await call(LEAD, proposal)).code, (await call(ALPHA, proposal)).code, (await call(BETA, proposal)).ok], ["unknown", "unknown", true]);
  const hears = async (who: string) => {
    const { integrations, resolutions } = await call(who, { action: "status" });
    const read = await call(who, { action: "result", integration: both.id });
    return [integrations.some((i: { id: string }) => i.id === both.id), resolutions.length, read.ok];
  };
  assert.deepEqual(await Promise.all([LEAD, ALPHA, BETA, GAMMA].map(hears)), [
    [false, 0, false],
    [false, 0, false],
    [true, 1, true],
    [true, 1, true],
  ]);
  assert.deepEqual(
    (await call(LEAD, { action: "status" })).integrations.map((i: { branches: Array<{ branch: string }> }) => i.branches.map((b) => b.branch)),
    [["one"]],
  );
});

test("what waits for a session is told only while it still concerns it, whichever finding it is", async (t) => {
  const whole = { id: "whole", label: "Whole", command: `node -e "process.exit(require('fs').existsSync('broken.flag') ? 1 : 0)"`, minutes: 1 };
  const { w, call } = tools(t, { checks: [whole] });
  const DELTA = "codex:delta";
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  w.repo.branch("three", { "broken.flag": "x\n" });
  for (const [who, branch] of [
    [ALPHA, "one"],
    [BETA, "two"],
    [GAMMA, "three"],
  ] as const) {
    await call(who, { action: "register", branch });
    await call(who, { action: "complete", branch, commit: w.repo.head(branch) });
  }
  w.leads(LEAD);
  await w.look();
  await w.integrations.start(w.repo.path);
  await w.integrations.settled(w.repo.path);
  await w.look();
  const rows = (key: string, states: string) =>
    w.db
      .prepare(`SELECT kind FROM development_notices WHERE session = ? AND state IN (${states}) ORDER BY kind`)
      .all(key)
      .map((r) => r.kind);
  const both = ["conflict", "integration-failed"];
  assert.deepEqual(
    [ALPHA, BETA, GAMMA, LEAD].map((key) => rows(key, "'waiting'")),
    [both, both, ["ci-failed"], both],
  );
  // One gives its branch up, one gives it to another, and one leads no more. No look comes in between.
  await call(BETA, { action: "release", branch: "two" });
  await call(GAMMA, { action: "release", branch: "three" });
  await call(DELTA, { action: "register", branch: "three" });
  w.db.prepare("UPDATE work_designations SET state = 'ended', reason = 'revoked', ended_at = 2 WHERE id = ?").run(`leads-${LEAD}`);
  assert.deepEqual(
    [ALPHA, BETA, GAMMA, LEAD].map((key) => w.development.asks(w.caller(key))!.news),
    [2, 0, 0, 0],
  );
  for (const key of [BETA, GAMMA, LEAD]) {
    const { leads, branches, meets, failures, integrations, news } = await call(key, { action: "status" });
    assert.deepEqual([leads, branches, meets, failures, integrations, news], [false, [], [], [], [], []], key);
  }
  assert.deepEqual([rows(BETA, "'void'"), rows(GAMMA, "'void'"), rows(LEAD, "'void'")], [both, ["ci-failed"], both]);
  const heard = async (key: string) => (await call(key, { action: "status" })).news.map((n: { kind: string }) => n.kind).sort();
  assert.deepEqual(await heard(ALPHA), both);
  // Whoever has it now is told at the next look.
  await w.look();
  assert.deepEqual([await heard(DELTA), await heard(GAMMA)], [["ci-failed"], []]);
});

test("a branch that is registered for a task can be taken over by the session that holds that task now, and by no other", async (t) => {
  const { w, call } = tools(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  const at = w.repo.head("one");
  w.holds("task-1", ALPHA);
  w.holds("task-2", BETA);
  assert.equal((await call(ALPHA, { action: "register", branch: "one", task: "task-1" })).ok, true);
  await w.look();
  const register = async (who: string, task?: string) => {
    const said = await call(who, { action: "register", branch: "one", ...(task && { task }) });
    return said.ok ? [said.branch.session, said.branch.task] : said.reason;
  };
  const theirs = "Another session works on that branch.";
  const unheld = "This session doesn't hold that task.";
  // Its session holds the task: nothing is taken from it, whatever is named.
  assert.deepEqual([await register(BETA), await register(BETA, "task-1"), await register(BETA, "task-2")], [theirs, unheld, theirs]);
  assert.deepEqual([w.development.asks(w.caller(BETA))!.toTakeOver, w.development.asks(w.caller(ALPHA))!.yourBranches], [undefined, ["one"]]);

  // The task passes to BETA. The branch is that one's to take over, and ALPHA has no say in it from then on.
  w.holds("task-1", BETA, "revoked");
  w.holds("task-3", ALPHA);
  const passed = "Its task has passed to another session, and the branch with it.";
  const acts = async (who: string) => [
    await register(who),
    await register(who, "task-3"),
    (await call(who, { action: "complete", branch: "one", commit: at })).reason,
    (await call(who, { action: "reopen", branch: "one" })).reason,
    (await call(who, { action: "release", branch: "one" })).reason,
  ];
  assert.deepEqual(await acts(ALPHA), Array(5).fill(passed));
  assert.equal((await call(ALPHA, { action: "integrate", branches: ["one"] })).code, "refused");
  assert.deepEqual([w.development.asks(w.caller(ALPHA))!.yourBranches, (await call(ALPHA, { action: "status" })).branches], [[], []]);
  assert.deepEqual(w.development.asks(w.caller(BETA))!.toTakeOver, [{ branch: "one", task: "task-1" }]);
  const seen = await call(BETA, { action: "status" });
  assert.deepEqual([seen.toTakeOver, seen.branches[0].session, seen.branches[0].passedTo], [[{ branch: "one", task: "task-1" }], ALPHA, BETA]);
  const name = "Its task passed to you. While you hold that task, name it to take the branch over from the session that registered it.";
  assert.deepEqual([await register(BETA), await register(BETA, "task-2"), await register(GAMMA)], [name, name, theirs]);
  assert.match((await call(BETA, { action: "complete", branch: "one", commit: at })).reason, /Register the branch first/);

  assert.deepEqual(await register(BETA, "task-1"), [BETA, "task-1"]);
  w.restart();
  await w.look();
  const noted = w.db.prepare("SELECT actor, reason FROM audit_log WHERE action = 'development-take-over'").all();
  assert.deepEqual(
    noted.map((r) => [JSON.parse(String(r.actor)).sessionId, r.reason]),
    [["beta", `one, from ${ALPHA}`]],
  );
  assert.deepEqual([w.development.asks(w.caller(BETA))!.yourBranches, w.development.asks(w.caller(BETA))!.toTakeOver], [["one"], undefined]);
  // What ALPHA sends late is refused, and changes nothing.
  const late = await acts(ALPHA);
  assert.deepEqual(late, [theirs, theirs, "Register the branch first.", "Register the branch first.", "This session didn't register that branch."]);
  const row = w.branches.row(w.repo.path, "one")!;
  assert.deepEqual([row.session, row.task, row.state], [BETA, "task-1", "active"]);
  // Nobody holds it once it is done. It stays BETA's, and nobody takes it.
  w.holds("task-1", null, "completed");
  assert.equal(await register(ALPHA, "task-3"), theirs);
  assert.equal((await call(BETA, { action: "complete", branch: "one", commit: at })).branch.state, "complete");
});

test("a branch whose task has passed on stays so once nobody holds the task any more, however its last holder left it", async (t) => {
  const { w, call } = tools(t);
  const passed = "Its task has passed to another session, and the branch with it.";
  for (const how of ["completed", "released", "lapsed"] as const) {
    const [ref, task] = [`work-${how}`, `task-${how}`];
    w.repo.branch(ref, { [`${how}.txt`]: "1\n" });
    const act = async (who: string, action: string, more = {}) => {
      const { ok, reason } = await call(who, { action, branch: ref, ...more });
      return ok ? "done" : reason;
    };
    w.holds(task, ALPHA);
    assert.equal(await act(ALPHA, "register", { task }), "done");
    // BETA has the task, never registers the branch, and is through with it.
    w.later(1000);
    w.holds(task, BETA, "revoked");
    w.later(1000);
    w.holds(task, null, how);
    w.restart();
    await w.look();
    const commit = w.repo.head(ref);
    const late = [await act(ALPHA, "release"), await act(ALPHA, "complete", { commit }), await act(ALPHA, "reopen"), await act(ALPHA, "register")];
    assert.deepEqual(late, Array(4).fill(passed), how);
    assert.equal((await call(ALPHA, { action: "integrate", branches: [ref] })).code, "refused");
    assert.ok(!w.development.asks(w.caller(ALPHA))!.yourBranches.includes(ref));
    const row = w.branches.row(w.repo.path, ref)!;
    assert.deepEqual([row.session, row.task], [ALPHA, task]);
    // Nobody takes it without the task, BETA neither. Whoever claims that next does.
    assert.equal(w.development.asks(w.caller(BETA))!.toTakeOver, undefined);
    assert.notEqual(await act(BETA, "register", { task }), "done");
    w.holds(task, GAMMA);
    assert.equal(await act(GAMMA, "register", { task }), "done");
    assert.equal(await act(ALPHA, "release"), "This session didn't register that branch.");
  }
  // One that finished the task itself keeps its branch, and so does one that gave the task back while nobody else has it.
  for (const how of ["completed", "released"] as const) {
    w.repo.branch(`own-${how}`, { [`own-${how}.txt`]: "1\n" });
    w.holds(`own-${how}`, ALPHA);
    await call(ALPHA, { action: "register", branch: `own-${how}`, task: `own-${how}` });
    w.holds(`own-${how}`, null, how);
    assert.equal((await call(ALPHA, { action: "release", branch: `own-${how}` })).ok, true);
  }
});

test("whoever leads a part of the project is told of what waits only while it is in that part", async (t) => {
  let task = "its-task";
  const { w, call } = tools(t, {}, (designation, of) => designation === `leads-${LEAD}` && of === task);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  await call(ALPHA, { action: "register", branch: "one" });
  await call(BETA, { action: "register", branch: "two" });
  w.db.prepare("UPDATE development_branches SET task = 'its-task' WHERE ref = 'one'").run();
  w.leads(LEAD, "a workstream");
  await w.look();
  const news = () => w.development.asks(w.caller(LEAD))!.news;
  assert.equal(news(), 1);
  task = "another"; // its task went to another workstream
  assert.equal(news(), 0);
  assert.deepEqual((await call(LEAD, { action: "status" })).news, []);
  // Nobody had read it to them. Once it is their part again, a look tells them after all.
  task = "its-task";
  await w.look();
  assert.deepEqual(
    (await call(LEAD, { action: "status" })).news.map((n: { kind: string }) => n.kind),
    ["conflict"],
  );
});

test("nobody is woken for what is somebody else's by then, up to the moment the message is handed over", async (t) => {
  const { went, meanwhile, send } = messenger();
  const { w, call } = tools(t, { wake: true }, undefined, send);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  await call(ALPHA, { action: "register", branch: "one" });
  await call(BETA, { action: "register", branch: "two" });
  w.leads(LEAD);
  // While the first is on its way another stops leading, and one gives its branch up while its own is.
  meanwhile.accepted = (who) => {
    if (who === ALPHA) w.db.prepare("UPDATE work_designations SET state = 'ended', reason = 'revoked', ended_at = 2 WHERE id = ?").run(`leads-${LEAD}`);
    if (who === BETA) return call(BETA, { action: "release", branch: "two" });
  };
  await w.development.pass();
  const theirs = "The finding no longer holds, was read, or is somebody else's now.";
  assert.deepEqual(went, [
    [ALPHA, "handed over"],
    [LEAD, theirs],
    [BETA, theirs],
  ]);
  w.later(2 * 60 * 60_000);
  went.length = 0;
  w.db.prepare("UPDATE development_notices SET sent_at = NULL, state = 'waiting' WHERE session = ?").run(BETA);
  await w.development.pass();
  assert.deepEqual(went, [], "and what was held back then isn't tried again");
  const states = w.db.prepare("SELECT session, state FROM development_notices ORDER BY session").all();
  assert.deepEqual(
    states.map((r) => [r.session, r.state]),
    [
      [ALPHA, "sent"],
      [LEAD, "void"],
      [BETA, "void"],
    ],
  );
});

test("once the owner turns waking off nobody else is woken, at whichever moment of a pass, and what waits is still read", async (t) => {
  const { went, meanwhile, send } = messenger();
  const { w, call } = tools(t, { wake: true }, undefined, send);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  await call(ALPHA, { action: "register", branch: "one" });
  await call(BETA, { action: "register", branch: "two" });
  w.leads(LEAD);
  const { project: _, revision: __, ...settings } = w.projects.of(w.repo.path);
  const set = (change: object) => w.projects.save(w.repo.path, { ...settings, ...change }, w.projects.of(w.repo.path).revision);
  const news = () => [ALPHA, BETA, LEAD].map((key) => w.development.asks(w.caller(key))!.news);
  const off = "Waking sessions for this was turned off.";
  for (const change of [{ wake: false }, { mode: "observe" }, { mode: "off" }])
    for (const [moment, first] of [
      ["asked", off],
      ["accepted", off],
      ["left", "handed over"],
    ] as const) {
      const about = `${JSON.stringify(change)}, ${moment}`;
      meanwhile[moment] = () => set(change);
      await w.development.pass();
      delete meanwhile[moment];
      assert.deepEqual(went, [[ALPHA, first]], about);
      w.later(61 * 60_000); // whatever holds a second message back for a while is over
      await w.development.pass();
      assert.equal(went.length, 1, about);
      set({ wake: false });
      assert.deepEqual(news(), [1, 1, 1], about);
      set({});
      went.length = 0;
      w.db.exec("UPDATE development_notices SET state = 'waiting', message = NULL, sent_at = NULL");
    }
  await w.development.pass();
  assert.deepEqual(went, [
    [ALPHA, "handed over"],
    [LEAD, "handed over"],
    [BETA, "handed over"],
  ]);
  assert.deepEqual((await call(BETA, { action: "status" })).news.length, 1);
});

test("news whose arrival is uncertain isn't sent to its session again: after an hour those who lead are told of it once, and with nobody to tell, the owner", async (t) => {
  const arrives: Record<string, "observed" | "uncertain"> = {};
  const { sent, on, send } = journaled((who) => arrives[who] ?? "observed");
  const { w, call } = tools(t, { wake: true }, undefined, send);
  on.ledger = w.db;
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  await call(ALPHA, { action: "register", branch: "one" });
  await call(BETA, { action: "register", branch: "two" });
  let engine = w.development;
  /** So many minutes with a pass in each ten, and whom a message went to. */
  const passes = async (minutes: number) => {
    sent.length = 0;
    for (let i = 0; i < minutes / 10; i++) {
      await engine.pass();
      w.later(10 * 60_000);
    }
    return sent.slice();
  };
  const unheard = () => engine.view(w.repo.path).unheard.map((u) => [u.kind, u.session, u.branches.slice().sort()]);
  arrives[ALPHA] = "uncertain";
  assert.deepEqual((await passes(50)).sort(), [ALPHA, BETA].sort());
  assert.deepEqual(unheard(), [], "it may still be read");

  // Nobody leads: it is the owner's to see. BETA hasn't read its own either, which did arrive.
  assert.deepEqual(await passes(60), []);
  assert.deepEqual(unheard(), [["conflict", ALPHA, ["one", "two"]]]);
  engine = w.restart().development;
  assert.deepEqual([await passes(60), unheard().length], [[], 1]);

  // Somebody leads now. That one hears of the conflict itself, and that ALPHA may not know of it.
  w.leads(LEAD);
  arrives[LEAD] = "uncertain";
  assert.deepEqual(await passes(50), [LEAD]);
  assert.deepEqual(unheard(), [], "the leader may still read it");
  await passes(120);
  assert.deepEqual(
    unheard()
      .map(([, who]) => who)
      .sort(),
    [ALPHA, LEAD],
    "the leader may not know of it either",
  );
  w.db.prepare("UPDATE work_designations SET state = 'ended', reason = 'revoked', ended_at = 2 WHERE id = ?").run(`leads-${LEAD}`);
  w.leads(GAMMA);
  assert.deepEqual(await passes(50), [GAMMA]);
  const { news } = await call(GAMMA, { action: "status" });
  const [own, other] = [news.find((n: any) => !n.notHeardBy), news.find((n: any) => n.notHeardBy)];
  assert.deepEqual([news.length, other.kind, other.notHeardBy, other.facts], [2, own.kind, ALPHA, own.facts]);
  assert.match(other.next, /isn't sent there again/);
  assert.deepEqual([await passes(120), unheard()], [[], []], "once");

  assert.equal((await call(ALPHA, { action: "status" })).news.length, 1, "and it still waits there to be read");
});

test("a session that works in another project by now isn't woken for what it can't read there, and is once it is back", async (t) => {
  const { went, meanwhile, send } = messenger();
  const unreadable = "C:/a folder that can't be read";
  const { w, call } = tools(t, { wake: true }, undefined, send, (folder) => {
    if (folder === unreadable) throw new Error("It can't be read now.");
    return folder.startsWith("C:/another") ? "C:/another/project" : w.repo.path;
  });
  const one = w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  await call(ALPHA, { action: "register", branch: "one" });
  await call(BETA, { action: "register", branch: "two" });
  const moved = "The session works in another project now.";
  for (const folder of ["C:/another/project/src", unreadable]) {
    w.session(ALPHA, folder);
    went.length = 0;
    w.db.exec("UPDATE development_notices SET state = 'waiting', message = NULL, sent_at = NULL");
    for (let hour = 0; hour < 3; hour++) {
      await w.development.pass();
      w.later(61 * 60_000);
    }
    assert.deepEqual(new Set(went.filter(([who]) => who === ALPHA).map(([, what]) => what)), new Set([moved]), folder);
    assert.ok(went.some(([who, what]) => who === BETA && what === "handed over"));
  }
  // It moves while its message is on its way.
  w.session(ALPHA, one);
  went.length = 0;
  meanwhile.folder = "C:/another/project";
  await w.development.pass();
  assert.deepEqual(went[0], [ALPHA, moved]);
  delete meanwhile.folder;
  w.db.exec("UPDATE development_notices SET state = 'waiting', message = NULL, sent_at = NULL");
  await w.development.pass();
  assert.deepEqual(went.findLast(([who]) => who === ALPHA)![1], "handed over");
  assert.equal((await call(ALPHA, { action: "status" })).news.length, 1);
});

test("news that nobody can judge now is kept back, whoever asks for it, and what holds after all isn't lost", async (t) => {
  const { went, send } = messenger();
  const { w, call } = tools(t, { wake: true }, undefined, send);
  w.repo.git(["branch", "release", "main"]);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  const two = w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  for (const [key, branch] of [
    [ALPHA, "one"],
    [BETA, "two"],
  ] as const) {
    await call(key, { action: "register", branch });
    await call(key, { action: "complete", branch, commit: w.repo.head(branch) });
  }
  await call(ALPHA, { action: "integrate" });
  await w.integrations.settled(w.repo.path);
  const { project: _, revision: __, ...settings } = w.projects.of(w.repo.path);
  const target = (to: string | null) => w.projects.save(w.repo.path, { ...settings, target: to }, w.projects.of(w.repo.path).revision);
  const count = (key: string) => w.development.asks(w.caller(key))!.news;
  const kinds = async (key: string) => (await call(key, { action: "status" })).news.map((n: { kind: string }) => n.kind).sort();
  assert.deepEqual([count(ALPHA), count(BETA)], [2, 2]);
  // One that isn't there: no look can say which branch it is.
  target("nowhere");
  assert.deepEqual([count(ALPHA), await kinds(ALPHA)], [0, []]);
  assert.match((await call(ALPHA, { action: "status" })).trouble, /no branch nowhere/);
  await w.development.pass();
  assert.deepEqual(went, []);
  // The one it was before, by its name: all of it holds, and is told.
  target("main");
  assert.deepEqual(await kinds(ALPHA), ["conflict", "integration-failed"]);
  // Another one, and the branch has moved on as well: neither the conflict nor the integration is so any more. What the
  // look for the new one finds is told: both still change that file, and Git merges it.
  await call(BETA, { action: "complete", branch: "two", commit: w.repo.commit({ "src/a.txt": lines({ 9: "two" }) }, "Elsewhere", two) });
  target("release");
  assert.deepEqual([count(BETA), await kinds(BETA)], [0, ["overlap"]]);
  await w.development.pass();
  assert.deepEqual(went, []);
});

test("a session isn't handed what an integration said of commits that a look has found to be old, also before a pass", async (t) => {
  const { w, call } = tools(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  const two = w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  for (const [key, branch] of [
    [ALPHA, "one"],
    [BETA, "two"],
  ] as const) {
    await call(key, { action: "register", branch });
    await call(key, { action: "complete", branch, commit: w.repo.head(branch) });
  }
  const integrate = async () => {
    await call(ALPHA, { action: "integrate" });
    await w.integrations.settled(w.repo.path);
  };
  const heard = async (key: string) => (await call(key, { action: "status" })).news.filter((n: { kind: string }) => n.kind === "integration-failed").length;
  await integrate();
  assert.equal(await heard(ALPHA), 1);
  w.repo.commit({ "src/a.txt": lines({ 5: "two, again" }) }, "More", two);
  await w.branches.observe(w.repo.path);
  assert.equal(w.development.asks(w.caller(BETA))!.news, 1, "the conflict of the two, and not what was made of them");
  assert.equal(await heard(BETA), 0);
});

test("another project's integration is as unknown as none, whatever became of it", async (t) => {
  const { w, call } = tools(t);
  w.leads(LEAD);
  const scope = ending(t);
  const other = new Repo(scope, { "src/a.txt": lines() });
  const theirs = engineOn(w.db, other.path, tempDir(scope, "ac-dev-data-"));
  theirs.projects.save(other.path, { mode: "coordinate" }, 0);
  const at = other.branch("topic", { "src/a.txt": lines({ 5: "topic" }) });
  const caller = { ...w.caller(BETA), principal: { ...w.caller(BETA).principal, workspace: other.path } } as never;
  await theirs.branches.register(caller, { branch: "topic" });
  await theirs.branches.complete(caller, "topic", other.head("topic"));
  const { id } = await theirs.integrations.start(other.path);
  await theirs.integrations.settled(other.path);
  const said = async (integration: string, commit: unknown) =>
    Promise.all([call(LEAD, { action: "resolve", integration, commit }), call(LEAD, { action: "result", integration })]);
  const unknown = await said("di-none", null);
  assert.deepEqual(
    unknown.map((a) => [a.ok, a.code]),
    [
      [false, "unknown"],
      [false, "unknown"],
    ],
  );
  for (const state of [null, "topic moved on"]) {
    assert.equal(theirs.integrations.view(id)!.stale, state);
    for (const commit of [null, other.head("topic"), "x"]) assert.deepEqual(await said(id, commit), unknown);
    other.commit({ "src/a.txt": lines({ 5: "later" }) }, "More", at);
    await theirs.look();
  }
});

test("a finished branch is integrated and its result read, and a refusal is answered and recorded", async (t) => {
  const { w, call, refused } = tools(t, { checks: [{ id: "same", label: "Same", command: "node -e 0", minutes: 1 }] });
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  const at = w.repo.head("one");
  w.repo.branch("two", { "src/b.txt": lines({ 5: "two" }) });
  await call(ALPHA, { action: "register", branch: "one" });
  await call(BETA, { action: "register", branch: "two" });
  assert.deepEqual(await call(BETA, { action: "register", branch: "one" }), {
    ok: false,
    code: "refused",
    reason: "Another session works on that branch.",
  });
  assert.equal((await call(ALPHA, { action: "integrate" })).code, "refused");
  assert.equal((await call(ALPHA, { action: "complete", branch: "one", commit: at.replace(/^./, (digit) => (digit === "0" ? "1" : "0")) })).code, "stale");
  assert.equal((await call(ALPHA, { action: "complete", branch: "one" })).code, "invalid");
  assert.equal((await call(ALPHA, { action: "complete", branch: "one", commit: at })).branch.state, "complete");
  const { integration } = await call(ALPHA, { action: "integrate" });
  await w.integrations.settled(w.repo.path);
  const result = (await call(ALPHA, { action: "result", integration: integration.id })).integration;
  assert.deepEqual([result.state, result.outOfDate, result.checks[0].passed, result.startedBy], ["passed", null, true, ALPHA]);
  assert.equal((await call(ALPHA, { action: "result", integration: "di-none" })).code, "unknown");
  assert.equal((await call(ALPHA, { action: "merge" })).code, "invalid");
  assert.deepEqual(refused, ["beta: register", "alpha: integrate"]);
});

test("list_tasks says how to take part, only where the project coordinates its branches", async (t) => {
  const { w, call } = tools(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  await call(ALPHA, { action: "register", branch: "one" });
  await w.look();
  const { yourBranches, news, note } = w.development.asks(w.caller(ALPHA))!;
  assert.deepEqual([yourBranches, news], [["one"], 1]);
  assert.match(note, /development tool/);
  w.projects.save(w.repo.path, { mode: "observe" }, 1);
  assert.equal(w.development.asks(w.caller(ALPHA)), null);
});

test("it is offered only while agents take part somewhere, and a revoked session gets nothing", async (t) => {
  const { w, tool, call } = tools(t);
  assert.equal(tool.listed!(), true);
  w.revoke();
  assert.equal((await call(ALPHA, { action: "status" })).code, "refused");
  w.projects.save(w.repo.path, { mode: "observe" }, 1);
  assert.equal(tool.listed!(), false);
});

test("what was settled long ago is removed, and what is open stays with all that belongs to it", async (t) => {
  const { w, call } = tools(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  const three = w.repo.branch("three", { "src/a.txt": lines({ 5: "three" }) });
  for (const [key, branch] of [
    [ALPHA, "one"],
    [BETA, "two"],
    [GAMMA, "three"],
  ] as const)
    await call(key, { action: "register", branch });
  await w.look();
  const count = (table: string) => Number(w.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
  assert.equal(count("development_overlaps"), 3);
  w.repo.git(["worktree", "remove", "--force", three]);
  w.repo.git(["branch", "-D", "three"]);
  await w.look();
  for (const key of [ALPHA, BETA, GAMMA]) await call(key, { action: "status" });
  assert.equal(tidyDevelopment(w.db, w.clock()), 0, "nothing of it is old");
  const removed = tidyDevelopment(w.db, w.clock() + KEPT_MS + 60_000);
  assert.ok(removed > 0);
  assert.deepEqual([count("development_overlaps"), count("development_branches")], [1, 2], "the one that is still open, and its two branches");
  await w.look();
  assert.deepEqual((await call(ALPHA, { action: "status" })).news, [], "and nobody is told of it a second time");
});
