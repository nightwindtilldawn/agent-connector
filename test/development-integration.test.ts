// Integrations (src/development/integration.ts) on real Git repositories and with real commands: the order, a conflict
// that holds back only what needs it, whose failure it is, when a result goes stale, resolutions, and a restart.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runCommand, type Runner } from "../src/development/command.ts";
import type { CheckCommand, IntegrationView } from "../src/development/types.ts";
import { lines } from "./development-repo.ts";
import { development, engineOn } from "./development-world.ts";

const ALPHA = "claude:alpha";
const BETA = "codex:beta";
const LEAD = "claude:lead";

/** Passes when each named file says one of what is allowed: `node check.mjs`. */
const CHECK = `import { existsSync, readFileSync } from "node:fs";
const read = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim() : "");
const [a, b] = [read("a.flag"), read("b.flag")];
if (read("broken.flag")) { console.error("not ok 1 - broken by itself"); process.exit(1); }
if (a && b) { console.error("not ok 2 - a and b don't go together"); process.exit(1); }
console.log("ok");
`;
/** Fails for old.flag and for new.flag, and names which. */
const BOTH = `import { existsSync } from "node:fs";
const broken = ["old", "new"].filter((f) => existsSync(f + ".flag"));
for (const [i, f] of broken.entries()) console.log("not ok " + (i + 1) + " - " + f + " breaks");
process.exit(broken.length ? 1 : 0);
`;
const check = (command = "node check.mjs", id = "test"): CheckCommand => ({ id, label: "Tests", command, minutes: 2 });

async function world(
  t: TestContext,
  settings: { checks?: CheckCommand[]; setup?: CheckCommand | null } = {},
  run?: Runner,
  reaches?: (designation: string, task: string) => boolean,
  placed?: (folder: string) => string | null,
) {
  const files = { "check.mjs": CHECK, "src/a.txt": lines(), "src/b.txt": lines() };
  const w = development(t, { files, settings: { checks: [check()], ...settings }, run, reaches, placed });
  /** A branch with its worktree, registered by a session and reported complete. */
  const finished = async (ref: string, files: Record<string, string | null>, session = `claude:${ref}`, more: { needs?: string[]; from?: string } = {}) => {
    const at = w.repo.branch(ref, files, more.from ?? "main");
    await w.branches.register(w.caller(session), { branch: ref, needs: more.needs ?? [] });
    await w.branches.complete(w.caller(session), ref, w.repo.head(ref));
    return at;
  };
  const integrate = async (refs: string[] | null = null): Promise<IntegrationView> => {
    const { id } = await w.integrations.start(w.repo.path, refs);
    await w.integrations.settled(w.repo.path);
    return w.integrations.view(id)!;
  };
  return { ...w, finished, integrate };
}
const outcomes = (v: IntegrationView) => v.inputs.map((i) => `${i.ref} ${i.outcome}`);

test("finished branches are combined in the order they build on each other, and nothing of the project moves", async (t) => {
  const w = await world(t);
  await w.finished("ui", { "ui.txt": "ui\n" }, ALPHA, { needs: ["api"] });
  await w.finished("api", { "api.txt": lines(), "more.txt": lines() }, BETA);
  w.repo.branch("not-finished", { "other.txt": "x\n" });
  const before = w.repo.fingerprint();
  const v = await w.integrate();
  assert.deepEqual([v.state, v.stale, outcomes(v)], ["passed", null, ["api merged", "ui merged"]]);
  assert.match(v.inputs[0]!.why, /another builds on it/);
  // The combination is what merging them by hand gives.
  const by = w.repo.branch("by-hand", null);
  w.repo.git(["merge", "-q", "--no-edit", "api"], by);
  w.repo.git(["merge", "-q", "--no-edit", "ui"], by);
  assert.equal(v.tree, w.repo.git(["rev-parse", "by-hand^{tree}"]));
  assert.deepEqual(
    v.results.map((r) => [r.check, r.tree, r.passed]),
    [["test", v.tree, true]],
  );
  w.repo.git(["worktree", "remove", "--force", by]);
  w.repo.git(["branch", "-D", "by-hand"]);
  assert.deepEqual(readdirSync(w.folder), [], "its checkouts are gone");
  assert.throws(() => w.repo.git(["cat-file", "-e", v.commit!]), "the project has none of its commits");
  assert.notEqual(before, "");
});

test("an integration writes no file of the project or its checkouts", async (t) => {
  const w = await world(t);
  await w.finished("one", { "one.txt": "1\n" });
  await w.finished("two", { "two.txt": "2\n" });
  const before = w.repo.fingerprint();
  assert.equal((await w.integrate()).state, "passed");
  assert.equal(w.repo.fingerprint(), before);
});

test("a branch that conflicts is left out with what builds on it, and the rest goes on", async (t) => {
  const w = await world(t);
  await w.finished("one", { "src/a.txt": lines({ 5: "one" }) });
  await w.finished("two", { "src/a.txt": lines({ 5: "two" }), "two.txt": "2\n" });
  await w.finished("on-two", { "on-two.txt": "x\n" }, "claude:on-two", { needs: ["two"] });
  await w.finished("apart", { "apart.txt": "x\n" });
  const v = await w.integrate();
  assert.deepEqual([v.state, outcomes(v).sort()], ["conflict", ["apart merged", "on-two waiting", "one merged", "two conflict"]]);
  const two = v.inputs.find((i) => i.ref === "two")!;
  assert.deepEqual([two.against, two.conflicts], ["one", [{ path: "src/a.txt", kind: "contents" }]]);
  assert.deepEqual(
    v.results.map((r) => [[...r.of].sort(), r.passed]),
    [[["apart", "one"], true]],
    "what went in was checked",
  );
  assert.equal(w.notices.waiting(w.repo.path, "claude:apart"), 0);
});

test("whose failure it is: the target's, one branch's, or two that only fail together", async (t) => {
  await t.test("the target's own", async (t) => {
    const w = await world(t);
    w.repo.commit({ "broken.flag": "x\n" }, "Main breaks");
    await w.finished("one", { "one.txt": "1\n" });
    const v = await w.integrate();
    assert.deepEqual([v.state, v.failures], ["failed", [{ check: "test", cause: "target", refs: [] }]], "none of them is to blame, and it hasn't passed");
    await w.look();
    assert.deepEqual(w.told("claude:one"), [], "the target fails the same, so it isn't for the worker");
  });
  await t.test("what a branch adds to the target's own", async (t) => {
    const w = await world(t, { checks: [check("node both.mjs")] });
    w.repo.commit({ "both.mjs": BOTH, "old.flag": "x\n" }, "Main breaks");
    await w.finished("adds", { "new.flag": "x\n" }, BETA);
    await w.finished("fine", { "fine.txt": "x\n" });
    const v = await w.integrate();
    assert.deepEqual([v.state, v.failures], ["failed", [{ check: "test", cause: "branch", refs: ["adds"] }]]);
    await w.look();
    const [notice, ...more] = w.told(BETA);
    assert.deepEqual([notice!.kind, notice!.facts.class, notice!.facts.evidence, more.length], ["ci-failed", "regression", ["new breaks"], 0]);
    assert.deepEqual(w.told("claude:fine"), []);
  });
  await t.test("a target whose failure names nothing leaves it unknown, and only the leader hears of it", async (t) => {
    const w = await world(t, { checks: [check("node -e process.exit(1)")] });
    w.leads(LEAD);
    await w.finished("one", { "one.txt": "1\n" }, ALPHA);
    await w.finished("two", { "two.txt": "1\n" }, BETA);
    const v = await w.integrate();
    assert.deepEqual([v.state, v.failures], ["failed", [{ check: "test", cause: "unknown", refs: [] }]]);
    assert.deepEqual(
      [ALPHA, BETA, LEAD].map((s) => w.notices.waiting(w.repo.path, s)),
      [0, 0, 1],
    );
  });
  await t.test("one branch's own", async (t) => {
    const w = await world(t);
    await w.finished("good", { "a.flag": "1\n" });
    await w.finished("bad", { "broken.flag": "1\n" }, BETA);
    const v = await w.integrate();
    assert.deepEqual([v.state, v.failures], ["failed", [{ check: "test", cause: "branch", refs: ["bad"] }]]);
    await w.look();
    assert.deepEqual([w.told(BETA).map((n) => [n.kind, n.facts.check]), w.told("claude:good")], [[["ci-failed", "Tests"]], []]);
    assert.match(v.results.find((r) => r.of.includes("bad"))!.tail, /broken by itself/);
  });
  await t.test("two together", async (t) => {
    const w = await world(t);
    w.leads(LEAD);
    await w.finished("a", { "a.flag": "1\n" }, ALPHA);
    await w.finished("b", { "b.flag": "1\n" }, BETA);
    for (const n of [1, 2, 3]) await w.finished(`apart${n}`, { [`apart${n}.txt`]: "x\n" });
    const v = await w.integrate();
    assert.deepEqual([v.state, v.failures.map((f) => [f.cause, [...f.refs].sort()])], ["failed", [["together", ["a", "b"]]]]);
    const waiting = [ALPHA, BETA, LEAD, "claude:apart1"].map((s) => w.notices.waiting(w.repo.path, s));
    assert.deepEqual(waiting, [1, 1, 1, 0]);
    const trees = v.results.filter((r) => r.passed !== null).map((r) => r.tree);
    assert.ok(trees.length <= 12, `${trees.length} runs for five branches`);
  });
  await t.test("two of them, each by itself", async (t) => {
    const w = await world(t);
    await w.finished("bad", { "broken.flag": "1\n" });
    await w.finished("fine", { "fine.txt": "1\n" });
    await w.finished("base", { "base.txt": "1\n" });
    // Its failure is its own, though it can't be tried without what it builds on.
    await w.finished("on-base", { "a.flag": "1\n", "b.flag": "1\n" }, BETA, { needs: ["base"] });
    const v = await w.integrate();
    assert.deepEqual(v.failures.map((f) => [f.cause, ...f.refs].join(" ")).sort(), ["branch bad", "branch on-base"]);
  });
});

test("a check that fails once and passes on the same tree is flaky, and nobody's fault", async (t) => {
  let runs = 0;
  const w = await world(t, {}, async (command, options) =>
    ++runs === 1 ? { passed: false, exit: 1, ms: 5, tail: "timed out" } : runCommand(command, options),
  );
  await w.finished("one", { "one.txt": "1\n" });
  const v = await w.integrate();
  assert.deepEqual([v.state, v.failures, v.results.map((r) => r.passed)], ["passed", [{ check: "test", cause: "flaky", refs: [] }], [false, true]]);
});

test("a combination that passes says nothing of one branch by itself, and one that failed by itself is tried by itself", async (t) => {
  // It passes with mended.flag there, whoever brings it.
  const command =
    "node -e \"const f = require('node:fs').existsSync; if (f('b.flag') && !f('mended.flag')) { console.log('not ok 1 - b'); process.exit(1); }\"";
  const w = await world(t, { checks: [check(command)] });
  await w.finished("breaks", { "b.flag": "x\n" }, BETA);
  await w.finished("mends", { "mended.flag": "x\n" });
  const both = await w.integrate();
  assert.equal(both.state, "passed");
  const summary = (ref: string) => w.ci.summary(w.repo.path, w.repo.head(ref));
  assert.deepEqual([summary("breaks"), summary("mends")], [null, null]);
  const alone = await w.integrate(["breaks"]);
  await w.look();
  assert.deepEqual([alone.state, summary("breaks")!.state, w.told(BETA).map((n) => n.kind)], ["failed", "failed", ["ci-failed"]]);
  // It moves on without mending it. With the other one all is well, and it still fails by itself.
  w.repo.commit({ "more.txt": "x\n" }, "More", join(w.repo.root, "worktrees", "breaks"));
  const again = await w.integrate(["breaks", "mends"]);
  await w.look();
  assert.deepEqual([again.state, summary("breaks")!.state, w.told(BETA).map((n) => n.kind)], ["passed", "failed", ["ci-failed"]]);
  w.repo.commit({ "mended.flag": "x\n" }, "Mended", join(w.repo.root, "worktrees", "breaks"));
  assert.equal((await w.integrate(["breaks", "mends"])).state, "passed");
  await w.look();
  assert.deepEqual([summary("breaks")!.state, w.told(BETA).map((n) => n.kind)], ["passed", ["ci-verified", "overlap"]]);
});

test("a result and what it says of each commit are recorded together or not at all", async (t) => {
  const w = await world(t);
  await w.finished("one", { "one.txt": "1\n" });
  w.db.exec("CREATE TRIGGER fails BEFORE UPDATE ON development_integrations WHEN NEW.state = 'passed' BEGIN SELECT RAISE(ABORT, 'the disk is full'); END");
  const v = await w.integrate();
  assert.deepEqual([v.state, w.ci.summary(w.repo.path, w.repo.head("one"))], ["interrupted", null]);
  // A session that asked for it has no answer either, and hears that.
  const { id } = await w.integrations.startAs(w.caller("claude:one"), ["one"]);
  await w.integrations.settled(w.repo.path);
  assert.deepEqual(
    w.told("claude:one").map((n) => [n.kind, n.about]),
    [["integration-interrupted", id]],
  );
});

test("nobody's authority outlasts its withdrawal: not while a start is prepared, and not between two commands", async (t) => {
  let ran = 0;
  let meanwhile = () => {};
  const w = await world(t, { checks: [check("one", "one"), check("two", "two")] }, async () => {
    ran++;
    meanwhile();
    return { passed: true, exit: 0, ms: 1, tail: "" };
  });
  await w.finished("one", { "one.txt": "1\n" }, ALPHA);
  await t.test("the terms change between two commands", async () => {
    meanwhile = () => w.projects.save(w.repo.path, { ...w.projects.of(w.repo.path), checks: [check("three", "one")] }, w.projects.of(w.repo.path).revision);
    const { id } = await w.integrations.startAs(w.caller(ALPHA), ["one"]);
    await w.integrations.settled(w.repo.path);
    const v = w.integrations.view(id)!;
    assert.deepEqual([ran, v.state], [1, "interrupted"], "the second of the old commands isn't run, nor any new one under the old key");
    assert.match(v.stale!, /the checks/);
    assert.equal(w.ci.summary(w.repo.path, w.repo.head("one")), null);
  });
  await t.test("access is taken away while the start looks at the project", async () => {
    meanwhile = () => {};
    const observe = w.branches.observe.bind(w.branches);
    w.branches.observe = async (project) => {
      const look = await observe(project);
      w.revoke();
      return look;
    };
    const before = ran;
    await assert.rejects(w.integrations.startAs(w.caller(ALPHA), ["one"]), /isn't on for agents/);
    assert.deepEqual([ran - before, w.integrations.list(w.repo.path).length], [0, 1]);
  });
});

test("a result is stale once what a branch builds on is said differently, and another order is another integration", async (t) => {
  const w = await world(t);
  await w.finished("api", { "api.txt": "1\n" }, ALPHA);
  await w.finished("ui", { "ui.txt": "1\n" }, BETA);
  const first = await w.integrate();
  assert.equal(first.state, "passed");
  await w.branches.register(w.caller(BETA), { branch: "ui", needs: ["api", "not-there"] });
  await w.look();
  assert.match(w.integrations.view(first.id)!.stale!, /what a branch builds on changed/);
  const second = await w.integrate(["api", "ui"]);
  assert.deepEqual([second.state, outcomes(second)], ["conflict", ["api merged", "ui waiting"]]);
});

test("once it has run as often as it may, whose the failure is stays unknown", async (t) => {
  let ran = 0;
  const w = await world(t, {}, async (_, { cwd }) => {
    ran++;
    const flags = readdirSync(cwd).filter((f) => f.endsWith(".flag")).length;
    return { passed: flags < 11, exit: flags < 11 ? 0 : 1, ms: 1, tail: flags < 11 ? "" : "not ok 1 - too many" };
  });
  w.leads(LEAD);
  for (let i = 0; i < 14; i++) await w.finished(`b${i}`, { [`f${i}.flag`]: "x\n" });
  const v = await w.integrate();
  assert.ok(ran <= 26, `${ran} runs`);
  assert.deepEqual([v.state, v.failures.map((f) => f.cause)], ["failed", ["unknown"]]);
  assert.deepEqual([w.told("claude:b0").length, w.told(LEAD).length], [0, 1]);
});

test("a result is stale once a branch, the target or a check changes, and the same commits aren't checked twice", async (t) => {
  const w = await world(t);
  const at = await w.finished("one", { "one.txt": "1\n" });
  const first = await w.integrate();
  assert.equal((await w.integrate()).id, first.id, "nothing changed: the answer is there");
  w.repo.commit({ "one.txt": "2\n" }, "More", at);
  await w.look();
  assert.equal(w.integrations.view(first.id)!.stale, "one moved on");
  assert.throws(() => w.db.prepare("UPDATE development_integrations SET stale = NULL").run(), /keeps its result/);
  const second = await w.integrate(["one"]);
  assert.notEqual(second.id, first.id);
  w.repo.commit({ "main.txt": "x\n" }, "Main moves on");
  await w.look();
  assert.equal(w.integrations.view(second.id)!.stale, "main moved on");
  const third = await w.integrate(["one"]);
  w.projects.save(w.repo.path, { ...w.projects.of(w.repo.path), checks: [check("node check.mjs --again")] }, w.projects.of(w.repo.path).revision);
  await w.look();
  assert.match(w.integrations.view(third.id)!.stale!, /checks/);
});

test("asked for right after something changed, before any pass, an integration is a new one and not the old result", async (t) => {
  const w = await world(t);
  const at = await w.finished("one", { "one.txt": "1\n" }, ALPHA);
  w.repo.git(["branch", "release", "main"]);
  const { project: _, revision: __, ...settings } = w.projects.of(w.repo.path);
  let last = await w.integrate(["one"]);
  for (const [what, change, stale] of [
    ["another target at the same commit", () => w.projects.save(w.repo.path, { ...settings, target: "release" }, 1), /^the target is release now$/],
    ["opened again at the same commit", () => w.branches.complete(w.caller(ALPHA), "one", null), /^one was opened again$/],
    ["finished again at the same commit", () => w.branches.complete(w.caller(ALPHA), "one", w.repo.head("one")), null],
  ] as const) {
    await change();
    const next = await w.integrate(["one"]);
    assert.notEqual(next.id, last.id, what);
    assert.deepEqual([next.state, next.stale, next.target.ref, next.inputs[0]!.complete], ["passed", null, "release", !/^opened/.test(what)], what);
    const before = w.integrations.view(last.id)!.stale;
    if (stale) assert.match(before!, stale, what);
    else assert.equal(before, null, "it still says what is so");
    assert.equal((await w.integrate(["one"])).id, next.id, `${what}: and that one is given again`);
    last = next;
  }
  await t.test("one that is running on what has changed since is no reason to wait for the next pass", async () => {
    const slow = check('node -e "setTimeout(() => {}, 60000)"');
    w.projects.save(w.repo.path, { ...settings, target: "release", checks: [slow] }, w.projects.of(w.repo.path).revision);
    const old = await w.integrations.start(w.repo.path, ["one"]);
    while (!w.integrations.view(old.id)!.commit) await new Promise((r) => setTimeout(r, 20));
    w.repo.commit({ "one.txt": "2\n" }, "More", at);
    const next = await w.integrations.start(w.repo.path, ["one"]);
    assert.deepEqual([w.integrations.view(old.id)!.state, w.integrations.view(old.id)!.stale], ["interrupted", "one moved on"]);
    assert.deepEqual([next.inputs[0]!.commit, next.stale], [w.repo.head("one"), null]);
    w.integrations.stop(w.repo.path);
    await w.integrations.settled(w.repo.path);
  });
});

test("a start and a report go by a look that began after them, also while an older one is still under way", async (t) => {
  const w = await world(t);
  const at = await w.finished("one", { "one.txt": "1\n" }, ALPHA);
  let commits = 1;
  /** A look by the timer has read the branches, and goes on until it is let go. Meanwhile the session commits once more. */
  const during = async <T>(what: (commit: string) => Promise<T>) => {
    let [read, go] = [() => {}, () => {}];
    const reading = new Promise<void>((done) => (read = done));
    const held = new Promise<void>((done) => (go = done));
    const look = t.mock.method(w.source, "look", async (...of: Parameters<typeof w.source.look>) => {
      look.mock.restore();
      const seen = await w.source.look(...of);
      read();
      await held;
      return seen;
    });
    const older = w.branches.observe(w.repo.path);
    await reading;
    const commit = w.repo.commit({ "one.txt": `${++commits}\n` }, "More", at);
    const asked = what(commit);
    asked.catch(() => {}); // looked at below
    await new Promise((r) => setTimeout(r, 50));
    go();
    await older;
    return [commit, await asked] as const;
  };
  const [commit, started] = await during(() => w.integrations.startAs(w.caller(ALPHA), ["one"]));
  assert.equal(started.inputs[0]!.commit, commit);
  await w.integrations.settled(w.repo.path);
  const [last, reported] = await during((commit) => w.branches.complete(w.caller(ALPHA), "one", commit));
  assert.deepEqual([reported.commit, reported.state], [last, "complete"]);
});

test("the owner can't approve a resolution for commits that a look has found to be old, also before a pass has settled it", async (t) => {
  const w = await world(t);
  await w.finished("one", { "src/a.txt": lines({ 5: "one" }) }, ALPHA);
  const two = await w.finished("two", { "src/a.txt": lines({ 5: "two" }) }, BETA);
  const v = await w.integrate();
  const at = w.repo.branch("settled", null, "one");
  assert.throws(() => w.repo.git(["merge", "two"], at));
  const commit = w.repo.commit({ "src/a.txt": lines({ 5: "one and two" }) }, "One and two", at);
  const { id } = await w.integrations.resolve(w.caller(ALPHA), v.id, commit);
  w.repo.commit({ "src/a.txt": lines({ 5: "two, again" }) }, "More", two);
  await w.branches.observe(w.repo.path);
  await assert.rejects(w.integrations.decide(id, true, commit), /is stale already/);
  assert.equal(w.integrations.resolutions(w.repo.path)[0]!.state, "stale");
});

/** A conflict of one and two, and the commit that settles it, proposed. `finish`: a new commit of two that meets nobody. */
async function proposed(t: TestContext) {
  const w = await world(t);
  await w.finished("one", { "src/a.txt": lines({ 5: "one" }) }, ALPHA);
  const two = await w.finished("two", { "src/a.txt": lines({ 5: "two" }) }, BETA);
  w.repo.git(["branch", "release", "main"]);
  const at = w.repo.branch("settled", null, "one");
  assert.throws(() => w.repo.git(["merge", "two"], at));
  const commit = w.repo.commit({ "src/a.txt": lines({ 5: "one and two" }) }, "One and two", at);
  const { project: _, revision: __, ...settings } = w.projects.of(w.repo.path);
  return {
    ...{ ...w, commit },
    propose: async () => (await w.integrations.resolve(w.caller(ALPHA), (await w.integrate()).id, commit)).id,
    set: (to: object) => w.projects.save(w.repo.path, { ...settings, ...to }, w.projects.of(w.repo.path).revision),
    finish: () => w.repo.commit({ "src/a.txt": lines({ 9: "two" }) }, "Elsewhere", two),
    made: () => ["integrations", "checks"].map((of) => w.db.prepare(`SELECT count(*) AS n FROM development_${of}`).get()!.n),
    state: () => w.integrations.resolutions(w.repo.path)[0]!.state,
  };
}

test("an approval that comes with another target counts for the commits it was made for, and starts nothing for others", async (t) => {
  const w = await proposed(t);
  const id = await w.propose();
  await w.branches.complete(w.caller(BETA), "two", w.finish());
  w.set({ target: "release" });
  const before = w.made();
  await assert.rejects(w.integrations.decide(id, true, w.commit), /stale/);
  await w.integrations.settled(w.repo.path);
  assert.deepEqual([w.made(), w.state()], [before, "stale"]);
});

test("nothing is approved while nobody can say where the branches are, and the proposal waits", async (t) => {
  const w = await proposed(t);
  const id = await w.propose();
  const before = w.made();
  const refused = async (why: RegExp) => {
    await assert.rejects(w.integrations.decide(id, true, w.commit), why);
    await w.integrations.settled(w.repo.path);
    assert.deepEqual([w.made(), w.state()], [before, "proposed"]);
  };
  w.set({ target: "nowhere" });
  await refused(/no branch nowhere/);
  w.set({ mode: "off" });
  await refused(/is off/);
  w.set({});
  // The owner chooses another one while the look for the approval is under way.
  const look = t.mock.method(w.source, "look", async (...of: Parameters<typeof w.source.look>) => {
    look.mock.restore();
    w.set({ target: "release" });
    return w.source.look(...of);
  });
  await refused(/another target was chosen/i);
  // Both have the same time here, so the new one is known by its id.
  const old = new Set(w.integrations.list(w.repo.path).map((v) => v.id));
  await w.integrations.decide(id, true, w.commit);
  await w.integrations.settled(w.repo.path);
  const made = w.integrations.list(w.repo.path).filter((v) => !old.has(v.id));
  assert.deepEqual([w.state(), made.length], ["approved", 1]);
  assert.deepEqual([made[0]!.state, made[0]!.target.ref, outcomes(made[0]!)], ["passed", "release", ["one merged", "two resolved"]]);
});

for (const [what, moved, state] of [
  ["one of the two moves on", async (w: Awaited<ReturnType<typeof proposed>>) => void w.finish(), "stale"],
  ["the third is opened again", (w) => w.branches.complete(w.caller(LEAD), "three", null), "approved"],
] as const satisfies ReadonlyArray<readonly [string, (w: Awaited<ReturnType<typeof proposed>>) => Promise<unknown>, string]>)
  test(`right after an approval ${what}: nothing is started by itself`, async (t) => {
    const w = await proposed(t);
    await w.finished("three", { "three.txt": "3\n" }, LEAD);
    const id = await w.propose();
    const before = w.made();
    let looks = 0;
    // The first look is the approval's own, and the second the start's that follows it.
    const real = w.source.look.bind(w.source);
    t.mock.method(w.source, "look", async (...of: Parameters<typeof w.source.look>) => {
      if (++looks === 2) await moved(w);
      return real(...of);
    });
    await w.integrations.decide(id, true, w.commit);
    await w.integrations.settled(w.repo.path);
    assert.deepEqual([looks, w.made(), w.state()], [2, before, state]);
  });

test("a look by anybody while a check runs, or after it, takes the result back before it is published or shown", async (t) => {
  // What happens during the check, by the time it answers that all is well.
  let meanwhile: () => Promise<unknown> = async () => {};
  const run: Runner = async () => {
    await meanwhile();
    return { exit: 0, ms: 1, tail: "", passed: true };
  };
  const w = await world(t, {}, run);
  const one = await w.finished("one", { "one.txt": "1\n" });
  await w.finished("two", { "two.txt": "1\n" });
  const moved = async (what: () => void, says: RegExp) => {
    meanwhile = async () => {
      what();
      await w.branches.observe(w.repo.path); // as another session's report does: no pass of the engine comes in between
    };
    const v = await w.integrate();
    assert.deepEqual([v.state, v.results.map((r) => r.passed)], ["interrupted", [true]], "what the check said of its tree is kept, and is no result");
    assert.match(v.stale!, says);
    assert.deepEqual(w.told(LEAD), []);
  };
  w.leads(LEAD);
  await moved(() => void w.repo.commit({ "one.txt": "2\n" }, "More", one), /^one moved on$/);
  await w.branches.complete(w.caller("claude:one"), "one", w.repo.head("one"));
  await moved(() => void w.repo.commit({ "docs.txt": "x\n" }, "The target moves"), /^main moved on$/);
  meanwhile = () => w.branches.complete(w.caller("claude:two"), "two", null);
  assert.match((await w.integrate()).stale!, /^two was opened again$/);
  await w.branches.complete(w.caller("claude:two"), "two", w.repo.head("two"));
  meanwhile = async () => {};
  const v = await w.integrate();
  assert.deepEqual([v.state, v.stale], ["passed", null]);
  // And afterwards: what is shown is about how things are, though nothing has recorded yet that it is out of date.
  w.repo.commit({ "one.txt": "3\n" }, "Still more", one);
  await w.branches.observe(w.repo.path);
  const later = w.integrations.view(v.id)!;
  assert.deepEqual([later.state, later.stale, later.tree], ["passed", "one moved on", v.tree], "what it was stays on record");
  // Nor does an engine that starts before any pass has recorded it forget what was seen, of a branch or of the target.
  await w.branches.complete(w.caller("claude:one"), "one", w.repo.head("one"));
  const last = await w.integrate();
  assert.deepEqual([last.state, last.stale], ["passed", null]);
  w.repo.commit({ "docs.txt": "y\n" }, "The target moves again");
  await w.branches.observe(w.repo.path);
  assert.equal(w.integrations.view(last.id)!.stale, "main moved on");
  const { development, integrations } = w.restart();
  await development.recover();
  assert.equal(integrations.view(last.id)!.stale, "main moved on");
  assert.equal(development.summaries()[0]!.integration, null);
});

test("once Settings say something else of the target, no result counts before a look has found it, also after a restart", async (t) => {
  const w = await world(t);
  await w.finished("one", { "one.txt": "1\n" });
  w.repo.branch("release", null);
  const choose = (target: string | null) => {
    const { project: _, revision, ...settings } = w.projects.of(w.repo.path);
    w.projects.save(w.repo.path, { ...settings, target }, revision);
  };
  const first = await w.integrate();
  assert.deepEqual([first.target.ref, first.state, first.stale], ["main", "passed", null]);
  /** Nothing counts, in this engine and in one that starts now, and nothing is settled either. Then one looks. */
  const then = async (id: string, stale: string | null) => {
    const next = w.restart();
    next.integrations.refresh(w.repo.path);
    for (const { integrations, development } of [w, next]) {
      assert.match(integrations.view(id)!.stale!, /^another target was chosen/);
      assert.equal(development.summaries()[0]!.integration, null);
    }
    await next.look();
    assert.equal(w.integrations.view(id)!.stale, stale);
  };
  // Named, and it is the same branch as before.
  choose("main");
  await then(first.id, null);
  // The other one is at the same commit. A result is for the branch it is to go into, and not for its commit alone.
  choose("release");
  await then(first.id, "the target is release now");
  choose("main");
  await w.look();
  const again = await w.integrate();
  assert.deepEqual([again.target.ref, again.state, again.stale], ["main", "passed", null]);
  // Nothing is named, and what is found by itself is another branch than it was: the repository has a remote one by now.
  w.repo.git(["update-ref", "refs/remotes/origin/main", w.repo.head("main")]);
  w.repo.commit({ "ahead.txt": "x\n" }, "Main is ahead");
  await w.look();
  const ahead = await w.integrate();
  assert.deepEqual([ahead.state, ahead.stale], ["passed", null]);
  choose(null);
  await then(ahead.id, "the target is origin/main now");
});

test("a check that passed on a tree isn't run on that tree again", async (t) => {
  const ran: string[] = [];
  const w = await world(t, {}, async (command, options) => {
    ran.push(command);
    return runCommand(command, options);
  });
  await w.finished("one", { "one.txt": "1\n" });
  await w.integrate();
  // Another commit with the same files: another integration, the same tree.
  w.repo.git(["commit", "-q", "--amend", "-m", "Said better"], join(w.repo.root, "worktrees", "one"));
  const v = await w.integrate(["one"]);
  assert.deepEqual([v.state, v.results.map((r) => r.reused), ran.length], ["passed", [true], 1]);
});

test("a conflict is settled by a commit the owner approved, for these commits only", async (t) => {
  const w = await world(t);
  w.leads(LEAD);
  const one = await w.finished("one", { "src/a.txt": lines({ 5: "one" }) }, ALPHA);
  await w.finished("two", { "src/a.txt": lines({ 5: "two" }) }, BETA);
  const v = await w.integrate();
  assert.equal(v.state, "conflict");
  // BETA settles it in a checkout of its own.
  const at = w.repo.branch("settled", null, "one");
  assert.throws(() => w.repo.git(["merge", "two"], at));
  const commit = w.repo.commit({ "src/a.txt": lines({ 5: "one and two" }), "extra.txt": "x\n" }, "One and two", at);
  await assert.rejects(w.integrations.resolve(w.caller(BETA), v.id, w.repo.head("one")), /both conflicting branches/);
  await assert.rejects(w.integrations.resolve(w.caller("claude:stranger"), v.id, commit), /no such integration/);
  const proposed = await w.integrations.resolve(w.caller(BETA), v.id, commit);
  assert.deepEqual(proposed.files, [
    { path: "extra.txt", asked: false },
    { path: "src/a.txt", asked: true },
  ]);
  assert.equal((await w.integrate()).id, v.id, "a proposal changes nothing");
  await assert.rejects(w.integrations.decide(proposed.id, true, w.repo.head("two")), /isn't the commit you were shown/);
  w.later(1000);
  await w.integrations.decide(proposed.id, true, commit);
  await w.integrations.settled(w.repo.path);
  const [again] = w.integrations.list(w.repo.path);
  assert.deepEqual([again!.state, outcomes(again!)], ["passed", ["one merged", "two resolved"]]);
  assert.match(w.integrations.view(v.id)!.stale!, /an approved resolution .* changed/);
  // One of the two moves: the approval was for another commit.
  w.repo.commit({ "src/a.txt": lines({ 5: "one, later" }) }, "More", one);
  await w.look();
  assert.equal(w.integrations.resolutions(w.repo.path)[0]!.state, "stale");
  assert.throws(() => w.db.prepare("UPDATE development_resolutions SET state = 'approved'").run(), /exact commit/);
  const later = await w.integrate(["one", "two"]);
  assert.equal(later.state, "conflict");
});

test("a resolution is written only while its session still has a part in the two, and the integration is still current", async (t) => {
  let part = true;
  const w = await world(t, {}, undefined, (_, task) => part && task === "its-task");
  await w.finished("one", { "src/a.txt": lines({ 5: "one" }) }, ALPHA);
  await w.finished("two", { "src/a.txt": lines({ 5: "two" }) }, BETA);
  await w.finished("three", { "three.txt": "3\n" }, "claude:third");
  w.db.prepare("UPDATE development_branches SET task = 'its-task' WHERE ref = 'one'").run();
  w.leads(LEAD, "a workstream");
  const v = await w.integrate();
  assert.equal(v.state, "conflict");
  const at = w.repo.branch("settled", null, "one");
  assert.throws(() => w.repo.git(["merge", "two"], at));
  const commit = w.repo.commit({ "src/a.txt": lines({ 5: "one and two" }) }, "One and two", at);
  // Its own branch is in the integration, and isn't one of the two.
  await assert.rejects(w.integrations.resolve(w.caller("claude:third"), v.id, commit), /proposes a resolution/);
  // By the time Git has kept the commit, something is another way.
  const meanwhile = async (who: string, what: () => unknown) => {
    const kept = t.mock.method(w.source, "keep", async (...of: Parameters<typeof w.source.keep>) => {
      kept.mock.restore();
      await w.source.keep(...of);
      await what();
    });
    await w.integrations.resolve(w.caller(who), v.id, commit).finally(() => assert.equal(kept.mock.callCount(), 1));
  };
  // It leads there no more, and the target moved as well: of that it isn't told.
  const main = w.repo.head("main");
  await assert.rejects(
    meanwhile(LEAD, async () => {
      part = false;
      w.repo.commit({ "main.txt": "x\n" }, "Main moves on");
      await w.branches.observe(w.repo.path);
    }),
    /proposes a resolution/,
  );
  w.repo.git(["reset", "-q", "--hard", main]);
  await w.branches.observe(w.repo.path);
  await assert.rejects(
    meanwhile(BETA, () => w.branches.release(w.caller(BETA), "two")),
    /proposes a resolution/,
  );
  await assert.rejects(
    meanwhile(ALPHA, async () => {
      w.repo.commit({ "main.txt": "x\n" }, "Main moves on");
      await w.look();
    }),
    /out of date: main moved on/,
  );
  assert.deepEqual(w.integrations.resolutions(w.repo.path), []);
});

test("what moved while an integration was prepared is told only to a session that may still start it", async (t) => {
  let part = true;
  const w = await world(t, {}, undefined, (_, task) => part && task === "its-task");
  const one = await w.finished("one", { "one.txt": "1\n" }, ALPHA);
  await w.finished("two", { "two.txt": "2\n" }, BETA);
  w.db.prepare("UPDATE development_branches SET task = 'its-task'").run();
  w.leads(LEAD, "a workstream");
  let commits = 0;
  /** While the order of the commits that its look found is worked out, something is another way. */
  const start = async (what: () => void) => {
    const looked = t.mock.method(w.branches, "observe", async (project: string) => {
      looked.mock.restore();
      const seen = await w.branches.observe(project);
      const read = t.mock.method(w.source, "changes", async (...of: Parameters<typeof w.source.changes>) => {
        read.mock.restore();
        const changes = await w.source.changes(...of);
        what();
        w.repo.commit({ "one.txt": `more ${++commits}\n` }, "More", one);
        await w.branches.observe(project);
        return changes;
      });
      return seen;
    });
    await w.integrations.startAs(w.caller(LEAD), ["one", "two"]);
  };
  await assert.rejects(
    start(() => {}),
    /One moved on just now/,
  );
  await assert.rejects(
    start(() => (part = false)),
    /Report your own branch complete first/,
  );
  assert.deepEqual(w.integrations.list(w.repo.path), []);
});

test("what a session began in one project is neither written nor gone on with once it is in another", async (t) => {
  let elsewhere: string | null = null;
  const ran: string[] = [];
  let running = () => {};
  const run: Runner = async (command) => {
    ran.push(command);
    running();
    return { passed: true, exit: 0, ms: 1, tail: "" };
  };
  const checks = [check("one", "one"), check("two", "two")];
  const w = await world(t, { checks }, run, undefined, (folder) => elsewhere ?? folder);
  const other = w.repo.clone("other");
  w.projects.save(other, { mode: "coordinate", checks }, 0); // agents take part there as well
  await w.finished("one", { "src/a.txt": lines({ 5: "one" }) }, ALPHA);
  await w.finished("two", { "src/a.txt": lines({ 5: "two" }) }, BETA);
  const v = await w.integrate();
  assert.equal(v.state, "conflict");
  const at = w.repo.branch("settled", null, "one");
  assert.throws(() => w.repo.git(["merge", "two"], at));
  const settled = w.repo.commit({ "src/a.txt": lines({ 5: "one and two" }) }, "One and two", at);
  const more = w.repo.branch("more", { "more.txt": "1\n" });
  const last = w.repo.commit({ "more.txt": "2\n" }, "More", more);
  const known = () => ["branches", "integrations", "resolutions", "notices"].map((name) => w.db.prepare(`SELECT * FROM development_${name} ORDER BY id`).all());
  /** Runs it, and once Git has answered this for it, its session is in the other project. */
  const moving = async (reads: "changes" | "commit" | "keep", what: () => Promise<unknown>) => {
    const read = t.mock.method(w.source, reads, async (...of: never[]) => {
      read.mock.restore();
      const answer = await (w.source[reads] as (...of: never[]) => Promise<unknown>)(...of);
      elsewhere = other;
      return answer;
    });
    await what().finally(() => {
      assert.equal(elsewhere, other, "it moved in the middle");
      elsewhere = null;
    });
  };
  await w.look();
  for (const [what, reads, act] of [
    ["register", "changes", () => w.branches.register(w.caller(ALPHA), { branch: "more" })],
    ["complete", "commit", () => w.branches.complete(w.caller(ALPHA), "one", w.repo.head("one"))],
    ["reopen", "commit", () => w.branches.complete(w.caller(ALPHA), "one", null)],
    ["integrate", "changes", () => w.integrations.startAs(w.caller(ALPHA), ["one"])],
    ["resolve", "keep", () => w.integrations.resolve(w.caller(ALPHA), v.id, settled)],
  ] as const) {
    const before = known();
    await assert.rejects(moving(reads, act), /another project/, what);
    assert.deepEqual(known(), before, what);
  }
  await t.test("an integration of its own ends between two commands, and between two merges", async () => {
    await w.branches.register(w.caller(ALPHA), { branch: "more" });
    await w.branches.complete(w.caller(ALPHA), "more", last);
    ran.length = 0;
    running = () => (elsewhere = other);
    const started = await w.integrations.startAs(w.caller(ALPHA), ["more"]);
    await w.integrations.settled(w.repo.path);
    assert.deepEqual([ran, w.integrations.view(started.id)!.state], [["one"], "interrupted"]);
    elsewhere = null;
    ran.length = 0;
    w.leads(ALPHA);
    const merges = t.mock.method(w.source, "merges");
    const combined = t.mock.method(w.source, "combined", async (...of: Parameters<typeof w.source.combined>) => {
      combined.mock.restore();
      merges.mock.resetCalls();
      elsewhere = other;
      return w.source.combined(...of);
    });
    const again = await w.integrations.startAs(w.caller(ALPHA), ["more", "one"]);
    await w.integrations.settled(w.repo.path);
    assert.deepEqual([merges.mock.callCount(), ran, w.integrations.view(again.id)!.state], [0, [], "interrupted"]);
  });
});

for (const what of ["it builds on what isn't there", "it builds on the other one", "another check", "it isn't finished"] as const)
  test(`a start is prepared, and meanwhile ${what}: the result is the one it would have had after that, or none`, async (t) => {
    const w = await world(t, { checks: [check("good")] }, async (command) => {
      const passed = command === "good";
      return { passed, exit: passed ? 0 : 1, ms: 1, tail: "not ok 1 - a" };
    });
    await w.finished("ui", { "ui.txt": "1\n" }, ALPHA);
    await w.finished("api", { "api.txt": "1\n" }, BETA);
    const { project: _, revision: __, ...settings } = w.projects.of(w.repo.path);
    const set = (to: object) => w.projects.save(w.repo.path, { ...settings, ...to }, w.projects.of(w.repo.path).revision);
    const change = async () => {
      if (what === "it builds on what isn't there") await w.branches.register(w.caller(ALPHA), { branch: "ui", needs: ["not-there"] });
      if (what === "it builds on the other one") await w.branches.register(w.caller(ALPHA), { branch: "ui", needs: ["api"] });
      if (what === "another check") set({ checks: [check("bad")] });
      if (what === "it isn't finished") await w.branches.complete(w.caller(ALPHA), "ui", null);
    };
    /** As it was at first, without a word of what was made since. */
    const again = () => {
      set({});
      for (const table of ["reruns", "failures", "notices", "checks", "integrations"]) w.db.exec(`DELETE FROM development_${table}`);
      w.db.exec("UPDATE development_branches SET needs = '[]', completed = commit_id, state = 'complete'");
    };
    const start = async () => {
      const { id } = await w.integrations.start(w.repo.path);
      await w.integrations.settled(w.repo.path);
      const v = w.integrations.view(id)!;
      return v.stale ? null : [v.state, ...outcomes(v)];
    };
    await change();
    const expected = await start();
    const reads = ["commit", "look", "rules", "changes", "working", "merges", "differences", "combined"] as const;
    const source = w.source as unknown as Record<string, (...of: unknown[]) => Promise<unknown>>;
    const real = Object.fromEntries(reads.map((name) => [name, source[name]!.bind(source)]));
    let went = true;
    for (let turn = 0; went; turn++) {
      again();
      let seen = 0;
      went = false;
      // Right after Git has answered one more time than in the round before.
      const restore = () => reads.forEach((name) => void (source[name] = real[name]!));
      for (const name of reads)
        source[name] = async (...of) => {
          const answer = await real[name]!(...of);
          if (seen++ !== turn) return answer;
          restore();
          went = true;
          await change();
          return answer;
        };
      const result = await start().catch((error: Error) => {
        assert.match(error.message, /just now/);
        return null;
      });
      restore();
      if (!went) assert.ok(turn >= 5, `only ${turn} moments`);
      if (!went || !result) continue;
      assert.deepEqual(result, expected, `at moment ${turn}`);
      assert.deepEqual(await start(), expected, `at moment ${turn}, and asked again`);
    }
  });

test("a check that passed in one project says nothing of another with the same files, nor does what a session was told there", async (t) => {
  const passes = new Map<string, boolean>();
  const ran: string[] = [];
  let engine = "";
  const run: Runner = async () => {
    ran.push(engine);
    const passed = passes.get(engine)!;
    return { passed, exit: passed ? 0 : 1, ms: 1, tail: passed ? "ok" : "not ok 1 - this machine has no such program" };
  };
  const w = await world(t, {}, run);
  await w.finished("one", { "one.txt": "1\n" }, ALPHA);
  const clone = w.repo.clone("clone");
  const theirs = engineOn(w.db, clone, w.data, { run });
  theirs.projects.save(clone, { mode: "coordinate", checks: [check()] }, 0);
  await theirs.branches.register(w.caller(ALPHA), { branch: "one" });
  await theirs.branches.complete(w.caller(ALPHA), "one", w.repo.head("one"));
  const integrate = async (of: { integrations: typeof w.integrations }, project: string, name: string, passed: boolean) => {
    [engine, ran.length] = [name, 0];
    passes.set(name, passed);
    const { id } = await of.integrations.start(project, ["one"]);
    await of.integrations.settled(project);
    const v = of.integrations.view(id)!;
    return [v.state, v.results.some((r) => r.reused), ran.length > 0];
  };
  const [head, theirHead] = [w.repo.git(["rev-parse", "one^{tree}"]), w.repo.git(["rev-parse", "one^{tree}"], clone)];
  assert.equal(head, theirHead);
  assert.deepEqual(await integrate(w, w.repo.path, "here", true), ["passed", false, true]);
  assert.deepEqual(await integrate(theirs, clone, "there", false), ["failed", false, true], "it is run there too, and its own answer counts");
  // One key in both: what it was told of the one isn't what it was told of the other.
  const tell = (project: string) => w.notices.tell(project, [ALPHA], "integration-failed", "di-any", "integration:key:test", ["one"], {});
  assert.deepEqual([tell(w.repo.path), tell(clone), tell(clone)], [1, 1, 0]);
});

test("sessions start only so many integrations an hour, also where others start theirs while one is prepared", async (t) => {
  const w = await world(t, {}, async () => ({ passed: true, exit: 0, ms: 1, tail: "" }));
  await w.finished("one", { "one.txt": "1\n" }, ALPHA);
  const started = (n: number) => {
    const put = w.db.prepare(
      `INSERT INTO development_integrations (id, project, key, state, target, target_commit, inputs, engine, by_session, at, ended_at, stale)
       VALUES (?, ?, ?, 'interrupted', 'main', ?, '[]', 'any', ?, ?, ?, 'main moved on')`,
    );
    for (let i = 0; i < n; i++) put.run(`di-${i}`, w.repo.path, `key ${i}`, w.repo.head("main"), BETA, w.clock(), w.clock());
  };
  const order = t.mock.method(w.source, "changes", async (...of: Parameters<typeof w.source.changes>) => {
    order.mock.restore();
    const changes = await w.source.changes(...of);
    started(12);
    return changes;
  });
  await assert.rejects(w.integrations.startAs(w.caller(ALPHA), ["one"]), /at most 12 integrations an hour/);
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM development_integrations").get()!.n, 12);
  w.later(61 * 60_000);
  assert.ok(await w.integrations.startAs(w.caller(ALPHA), ["one"]));
  await w.integrations.settled(w.repo.path);
});

test("a check that is running ends as soon as its integration may not go on, whatever a pass is waiting for", async (t) => {
  let part = true;
  let [began, ended] = [0, 0];
  const run: Runner = (_, { signal }) =>
    new Promise((done) => {
      began++;
      signal.addEventListener("abort", () => done({ passed: false, exit: null, ms: ++ended, tail: "It was stopped." }), { once: true });
    });
  const w = await world(t, {}, run, (_, task) => part && task === "its-task");
  await w.finished("one", { "one.txt": "1\n" }, ALPHA);
  await w.finished("two", { "two.txt": "2\n" }, BETA);
  w.db.prepare("UPDATE development_branches SET task = 'its-task'").run();
  w.leads(LEAD, "a workstream");
  const { project: _, revision: __, ...settings } = w.projects.of(w.repo.path);
  const set = (change: object) => w.projects.save(w.repo.path, { ...settings, ...change }, w.projects.of(w.repo.path).revision);
  for (const [what, start, stops, why] of [
    ["the owner turned it off", () => w.integrations.start(w.repo.path), () => set({ mode: "off" }), /is off in this project/],
    ["agents take no part any more", () => w.integrations.startAs(w.caller(LEAD)), () => set({ mode: "observe" }), /isn't on for agents/],
    ["it leads there no more", () => w.integrations.startAs(w.caller(LEAD)), () => (part = false), /Report your own branch complete first/],
  ] as const) {
    const before = began;
    const { id } = await start();
    while (began === before) await new Promise((r) => setTimeout(r, 20));
    await w.development.pass();
    assert.equal(ended, before, `${what}: until then it goes on`);
    // A pass that waits, for GitHub or for Git, while the timer goes on.
    let go = () => {};
    const waits = t.mock.method(w.branches, "observe", async () => {
      await new Promise<void>((done) => (go = done));
      throw new Error("It took too long.");
    });
    const slow = w.development.pass();
    stops();
    const ticks = [w.development.pass(), w.development.pass()];
    assert.equal(ended, began, what);
    go();
    await Promise.all([slow, ...ticks]);
    waits.mock.restore();
    await w.integrations.settled(w.repo.path);
    const v = w.integrations.view(id)!;
    assert.deepEqual([v.state, v.results.length, readdirSync(w.folder)], ["interrupted", 0, []], what);
    assert.match(v.stale!, why);
    set({});
    part = true;
  }
});

test("once a branch's task is another session's, its earlier one goes on with no check of it, and what doesn't merge is the new one's", async (t) => {
  let meanwhile = () => {};
  let ran = 0;
  const w = await world(t, { checks: [check("one", "one"), check("two", "two")] }, async () => {
    ran++;
    meanwhile();
    return { passed: true, exit: 0, ms: 1, tail: "" };
  });
  w.holds("task-1", ALPHA);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  await w.branches.register(w.caller(ALPHA), { branch: "one", task: "task-1" });
  await w.branches.complete(w.caller(ALPHA), "one", w.repo.head("one"));
  // The task passes on while the first of two checks runs.
  meanwhile = () => w.holds("task-1", "codex:next", "revoked");
  const { id } = await w.integrations.startAs(w.caller(ALPHA), ["one"]);
  await w.integrations.settled(w.repo.path);
  assert.deepEqual([ran, w.integrations.view(id)!.state], [1, "interrupted"]);
  meanwhile = () => {};
  await assert.rejects(w.integrations.startAs(w.caller(ALPHA), ["one"]), /Report your own branch/);

  await w.finished("two", { "src/a.txt": lines({ 5: "two" }) }, BETA);
  await w.look();
  await w.integrate();
  const heard = (who: string) => w.told(who).map((n) => n.kind);
  assert.deepEqual([heard(ALPHA), heard("codex:next"), heard(BETA)], [[], ["conflict", "integration-failed"], ["conflict", "integration-failed"]]);
});

test("an engine that stops in the middle leaves it interrupted, and the next one goes on from what had passed", async (t) => {
  let stops = true;
  const ran: string[] = [];
  const w = await world(t, { checks: [check(), check("node check.mjs second", "second")] }, async (command, options) => {
    ran.push(command);
    if (stops && command.endsWith("second")) return new Promise(() => {}); // the engine is gone before it ends
    return runCommand(command, options);
  });
  await w.finished("one", { "one.txt": "1\n" });
  const { id } = await w.integrations.start(w.repo.path);
  while (ran.length < 2) await new Promise((r) => setTimeout(r, 20));
  assert.equal(readdirSync(w.folder).length, 1);
  stops = false;
  const next = w.restart();
  await next.integrations.recover();
  assert.deepEqual([next.integrations.view(id)!.state, readdirSync(w.folder)], ["interrupted", []]);
  const again = await next.integrations.start(w.repo.path);
  await next.integrations.settled(w.repo.path);
  const v = next.integrations.view(again.id)!;
  assert.deepEqual(
    [v.state, v.results.map((r) => [r.check, r.reused])],
    [
      "passed",
      [
        ["test", true],
        ["second", false],
      ],
    ],
  );
});

test("what an integration found goes to whoever has a branch's task now, and a branch named like a check is told of beside it", async (t) => {
  const w = await world(t);
  w.leads(LEAD);
  w.holds("task-1", ALPHA);
  // "test" is the check's id too. It conflicts with "one", and "one" fails together with "two".
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }), "a.flag": "x\n" });
  await w.branches.register(w.caller(ALPHA), { branch: "one", task: "task-1" });
  await w.branches.complete(w.caller(ALPHA), "one", w.repo.head("one"));
  await w.finished("two", { "b.flag": "x\n" }, BETA);
  await w.finished("test", { "src/a.txt": lines({ 5: "test" }), "more.txt": "x\n" }, "codex:test", { needs: ["two"] });
  const v = await w.integrate();
  assert.deepEqual([v.state, v.failures.map((f) => [f.check, f.cause])], ["failed", [["test", "together"]]]);
  assert.equal(v.inputs.find((i) => i.ref === "test")?.outcome, "conflict");
  const news = (who: string) =>
    w
      .told(who)
      .filter((n) => n.kind === "integration-failed")
      .map((n) => n.facts.check ?? n.facts.ref)
      .sort();
  assert.deepEqual(news(LEAD), ["test", "test"], "the conflict, and the check");
  // ALPHA loses its task before it reads that. Whoever has it next is told, and ALPHA again once it has it back.
  const holds = async (who: string | null) => {
    w.holds("task-1", who, "revoked");
    w.later(1000);
    await w.look();
    return [news(ALPHA), news("codex:next"), news(LEAD)];
  };
  assert.deepEqual(await holds(null), [[], [], []]);
  assert.deepEqual(await holds("codex:next"), [[], ["test", "test"], []]);
  assert.deepEqual(await holds(ALPHA), [["test", "test"], [], []]);
  assert.deepEqual(await holds(ALPHA), [[], [], []], "once");
});

test("an integration that the engine's end cut short is told once to the session that asked for it, and to nobody otherwise", async (t) => {
  let began = 0;
  const w = await world(t, {}, (_, { signal }) => {
    began++;
    return new Promise((done) => signal?.addEventListener("abort", () => done({ passed: false, exit: null, ms: 1, tail: "" })));
  });
  await w.finished("one", { "one.txt": "1\n" }, ALPHA);
  w.leads(LEAD);
  const news = () => [ALPHA, LEAD].map((who) => w.told(who).map((n) => [n.kind, n.facts.integration]));
  const nothing = [[], []];
  let engine = w.restart();
  /** One runs its check, and `ends` says how that goes on. Then the next engine starts, twice. */
  const cut = async (start: (by: typeof engine) => Promise<IntegrationView>, ends: (by: typeof engine) => unknown) => {
    const before = began;
    w.later(1000);
    const { id } = await start(engine);
    while (began === before) await new Promise((r) => setTimeout(r, 20));
    await ends(engine);
    for (let i = 0; i < 2; i++) {
      engine = w.restart();
      await engine.integrations.recover();
      await engine.look();
    }
    assert.equal(engine.integrations.view(id)!.state, "interrupted");
    return id;
  };
  const its = (by: typeof engine) => by.integrations.startAs(w.caller(ALPHA), ["one"]);
  // Without a goodbye, and with one.
  const died = await cut(its, () => {});
  assert.deepEqual(news(), [[["integration-interrupted", died]], []]);
  const closed = await cut(its, (by) => by.development.close());
  // The target has moved by then. It still has no answer.
  w.repo.commit({ "main.txt": "x\n" }, "Main moves on");
  await engine.look();
  assert.deepEqual([news(), news()], [[[["integration-interrupted", closed]], []], nothing]);

  // The owner asked for it, or ended it: no session waits for an answer.
  await cut(
    (by) => by.integrations.start(w.repo.path, ["one"]),
    () => {},
  );
  await cut(its, async (by) => {
    by.integrations.stop(w.repo.path);
    await by.integrations.settled(w.repo.path);
  });
  assert.deepEqual(news(), nothing);
  // It has started another since: that one's answer is what it waits for.
  await cut(its, (by) => by.development.close());
  const next = await cut(its, (by) => by.development.close());
  assert.deepEqual(news(), [[["integration-interrupted", next]], []]);
});

test("only one runs at a time, and it stops when its branch moves", async (t) => {
  const w = await world(t, { checks: [check('node -e "setTimeout(() => {}, 60000)"')] });
  const at = await w.finished("one", { "one.txt": "1\n" });
  await w.finished("two", { "two.txt": "1\n" });
  const first = await w.integrations.start(w.repo.path, ["one"]);
  await assert.rejects(w.integrations.start(w.repo.path, ["two"]), /is running/);
  while (!w.integrations.view(first.id)!.commit) await new Promise((r) => setTimeout(r, 20));
  w.repo.commit({ "one.txt": "2\n" }, "More", at);
  const began = Date.now();
  await w.look();
  await w.integrations.settled(w.repo.path);
  assert.ok(Date.now() - began < 20_000, "its command was ended");
  const v = w.integrations.view(first.id)!;
  assert.deepEqual([v.state, v.stale], ["interrupted", "one moved on"]);
});

test("a command is ended at its limit with what it started, and its checkout never deletes through a link", async (t) => {
  const w = await world(t);
  const kept = join(w.repo.root, "real-modules");
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, "keep.txt"), "x");
  await w.source.prepare();
  const at = join(w.folder, "linked");
  await w.source.checkout(w.repo.head("main"), at);
  symlinkSync(kept, join(at, "node_modules"), "junction");
  await w.source.discard(at);
  assert.deepEqual([existsSync(at), readdirSync(kept)], [false, ["keep.txt"]]);
  const began = Date.now();
  const ran = await runCommand(`node -e "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })"`, {
    cwd: w.repo.path,
    ms: 1000,
    signal: new AbortController().signal,
  });
  assert.deepEqual([ran.passed, ran.exit], [false, null]);
  assert.ok(Date.now() - began < 20_000, "nothing it started still holds its output");
  assert.match(
    (await runCommand("node -e \"console.log('no'); process.exit(3)\"", { cwd: w.repo.path, ms: 9000, signal: new AbortController().signal })).tail,
    /no/,
  );
});

test("a session starts one only where it leads, or where nobody leads, with its own finished branch", async (t) => {
  const w = await world(t);
  await w.finished("one", { "one.txt": "1\n" }, ALPHA);
  await assert.rejects(w.integrations.startAs(w.caller(BETA)), /Report your own branch/);
  w.leads(LEAD);
  await assert.rejects(w.integrations.startAs(w.caller(ALPHA)), /Only the session that leads/);
  const alone = await w.integrations.startAs(w.caller(ALPHA), ["one"]);
  assert.equal(alone.by, ALPHA, "its own branch it may check at any time");
  await w.integrations.settled(w.repo.path);
  w.repo.commit({ "main.txt": "x\n" }, "Main moves on");
  const { id } = await w.integrations.startAs(w.caller(LEAD));
  await w.integrations.settled(w.repo.path);
  assert.deepEqual([w.integrations.view(id)!.state, w.integrations.view(id)!.by], ["passed", LEAD]);
});
