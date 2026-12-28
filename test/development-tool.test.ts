// The agents' one tool (src/development/tool.ts): what a session gets of its own branches and of others', what the one
// that leads gets, and that nothing is offered where the owner hasn't let agents take part.
import assert from "node:assert/strict";
import { test } from "node:test";
import { developmentTool } from "../src/development/tool.ts";
import { KEPT_MS, tidyDevelopment } from "../src/development/schema.ts";
import { lines } from "./development-repo.ts";
import { development } from "./development-world.ts";

const [ALPHA, BETA, GAMMA, LEAD] = ["claude:alpha", "codex:beta", "claude:gamma", "claude:lead"];

function tools(t: { after(fn: () => void): void }, settings = {}, reaches?: (designation: string, task: string) => boolean) {
  const w = development(t, { settings, reaches });
  const refused: string[] = [];
  const tool = developmentTool(w.development, (call, why) => refused.push(`${(call.principal as { sessionId: string }).sessionId}: ${why}`));
  const call = async (key: string, args: Record<string, unknown>) => {
    const { principal, integration } = w.caller(key);
    return (await tool.run({ principal, integration, idempotencyKey: "r", args } as never)) as any;
  };
  return { w, tool, call, refused };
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
