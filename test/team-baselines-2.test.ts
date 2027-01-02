// Part 2 of 7. This was one file, split by running time so that CI runs the parts side by side: 6 more are
// beside it (test/team-baselines.test.ts is the first), and what they share is in test/team-baselines-setup.ts.
// Team: what a turn changed that its own measurement can't show (src/team-baselines.ts), on the engine's own wiring:
// real logs, real folders and real snapshots. The rule under test is one: if a file that always needs the owner was
// changed, or any file deleted, while a task was offered or held, in a folder of its sessions, that task is never
// completed without the owner, whoever did it.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { trackedFiles } from "../src/team-baselines.ts";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { LEAD, WORKER, OTHER, REVIEWER, wait, folder, git, setup, found } from "./team-baselines-setup.ts";

test("a tracked file the snapshots leave out that goes outside every turn, or while the engine is down, is the owner's", async (t) => {
  const file = "data/catalog.sqlite";
  for (const down of [false, true]) {
    const s = await setup(folder(t, "ac-team-tracked-"), { files: { [file]: "one" }, repository: "project", tree: true });
    const claim = await s.claim();
    await s.baseline();
    if (down) await s.stop();
    git(s.project, "rm", "-q", file);
    git(s.project, "commit", "-qm", "two");
    if (down) s.start();
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    s.write("work.txt", "done\n");
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    assert.equal(await s.finish(claim), "open");
    assert.deepEqual(
      s.view().found.map((f) => [f.reason, f.session, f.files.map((x) => `${x.status} ${x.path}`)]),
      [["sensitive-change", null, [`D ${file}`]]],
    );
    const { left_out } = s.parts.db.prepare("SELECT left_out FROM team_folder_looks").get() as { left_out: string };
    assert.deepEqual(Object.keys(JSON.parse(left_out)), [".env.local"], "it is watched for no longer");
    await s.stop();
  }
});

test("a file with a sensitive path that git tracks is watched in build output too; one it doesn't track there is not", async (t) => {
  const files = { "build/release.yml": "one\n", "vendor/bundle/auth.js": "one\n" };
  const s = await setup(folder(t, "ac-team-tracked-"), { files, repository: "project", tree: true });
  s.write("build/secrets.json", "made by a build");
  const claim = await s.claim();
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  s.write("build/release.yml", "two\n");
  s.write("build/secrets.json", " again");
  s.write("dist/token.js", "made by a build");
  s.write("out/billing.js", "kept\n");
  git(s.project, "add", "-f", "out/billing.js");
  s.delete("vendor/bundle/auth.js");
  await wait(2);
  s.log(WORKER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  const [[reason, why, ...named], ...more] = found(s);
  assert.deepEqual(
    [reason, why, named.sort(), more],
    ["sensitive-change", "files", ["A out/billing.js billing", "D vendor/bundle/auth.js deleted", "M build/release.yml release"], []],
  );
  await s.stop();
});

test("where git can't say what it tracks no look is made: the task waits, and is completed once it can", async (t) => {
  const s = await setup(folder(t, "ac-team-tracked-"), { files: { "data/catalog.sqlite": "one" }, repository: "project", tree: true });
  const claim = await s.claim();
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  s.write("work.txt", "done\n");
  await wait(2);
  s.log(WORKER, "end");
  await s.poll();
  const index = join(s.project, ".git", "index");
  const kept = readFileSync(index);
  writeFileSync(index, "no index");
  assert.equal(await s.baseline(), false);
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(found(s), [], "nothing is known, so nothing is said");
  writeFileSync(index, kept);
  assert.equal(await s.baseline(), true);
  s.parts.workClaims.sweep();
  await s.settled();
  assert.equal(s.parts.workingState.task(s.view().task)!.status, "done");
  await s.stop();
});

test("what git tracks in a folder is read by name: from its own index, in a folder of a repository, a linked worktree and a submodule, and never from a repository around it", async (t) => {
  const root = folder(t, "ac-team-names-");
  const [outer, inner, tree] = ["outer", "outer/inner", "tree"].map((name) => join(root, name));
  const put = (at: string, path: string) => {
    mkdirSync(join(at, path, ".."), { recursive: true });
    writeFileSync(join(at, path), "x");
  };
  const commit = (at: string) => (git(at, "add", "-A"), git(at, "commit", "-qm", "one"));
  const names = async (at: string, repository = at) => (await trackedFiles(at, repository)).sort();
  for (const path of ["a.db", "web/\u00e9 b.sqlite", "inner/c.db"]) put(outer, path);
  git(outer, "init", "-q");
  assert.deepEqual(await names(outer), [], "nothing is tracked yet");
  commit(outer);
  assert.deepEqual(await names(outer), ["a.db", "inner/c.db", "web/\u00e9 b.sqlite"]);
  assert.deepEqual(await names(join(outer, "web"), outer), ["\u00e9 b.sqlite"]);
  git(outer, "worktree", "add", "-q", tree);
  git(tree, "rm", "-q", "a.db");
  assert.deepEqual([await names(tree), (await names(outer)).length], [["inner/c.db", "web/\u00e9 b.sqlite"], 3], "each checkout has its own");
  const library = join(root, "library");
  put(library, "d.db");
  git(library, "init", "-q");
  commit(library);
  git(outer, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.replaceAll("\\", "/"), "web/sub");
  assert.deepEqual(await names(outer), [".gitmodules", "a.db", "inner/c.db", "web/sub/d.db", "web/\u00e9 b.sqlite"]);
  assert.deepEqual(await names(join(outer, "web"), outer), ["sub/d.db", "\u00e9 b.sqlite"]);
  // Its .git is gone: what the repository around it tracks there is something else.
  await assert.rejects(names(inner));
  await assert.rejects(trackedFiles(outer, outer, 1), "too slow");
});

test("a turn with no look at its folder from before it needs the owner; the look at its end serves the next one", async (t) => {
  // The folder couldn't be looked at, so the task isn't offered, until its session is in a turn already.
  const blind = t.mock.method(WorkspaceSnapshots.prototype, "snapshot", async () => {
    throw new Error("not now");
  });
  const s = await setup(folder(t, "ac-team-no-look-"));
  assert.equal(s.view().offer, null);
  blind.mock.restore();
  s.log(WORKER, "start");
  await wait(3);
  s.parts.workClaims.sweep();
  await s.settled();
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.deepEqual(s.checks(), [{ state: "none", files: null }]);
  await wait(3);
  s.log(WORKER, "start");
  await s.poll();
  s.write("work.txt", "two\n");
  s.log(WORKER, "end");
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(found(s), [["unassessed", "no-baseline"]], "the first turn alone");
  assert.deepEqual(s.checks(), [
    { state: "none", files: null },
    { state: "complete", files: "[]" },
  ]);
  await s.stop();
});

test("with a look before each turn, and nothing that needs the owner, the rule completes the task", async (t) => {
  const s = await setup(folder(t, "ac-team-looked-"));
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  assert.equal(await s.finish(claim), "done", JSON.stringify(found(s)));
  await s.stop();
});

test("a deletion while the engine was stopped during a turn is told with that turn, and the owner decides", async (t) => {
  const s = await setup(folder(t, "ac-team-restart-"));
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  assert.deepEqual(
    s.checks().map((c) => c.state),
    ["under-way"],
  );
  await s.stop();
  s.delete("old-2.txt");
  s.start();
  s.log(WORKER, "end");
  await s.poll();
  await s.turns.reconcile();
  assert.deepEqual(
    s.checks().map((c) => c.state),
    ["complete"],
  );
  assert.equal(await s.finish(claim), "open");
  assert.ok(found(s).some(([reason, why]) => reason === "sensitive-change" && why === "files"));
  assert.ok(!found(s).some(([reason]) => reason === "unassessed"));
  await s.stop();
});

/** The worker's one ordinary turn, in which it takes the task. */
async function worked(s: Awaited<ReturnType<typeof setup>>) {
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  await s.poll();
  await wait(3);
  return claim;
}
/** Each thing found, with the session it names: null when nobody can tell whose it was. */
const named = (s: Awaited<ReturnType<typeof setup>>) => s.view().found.map((f) => [f.reason, f.why, f.session, ...f.files.map((x) => `${x.status} ${x.path}`)]);

test("a turn whose marks say no time leaves no record, and what it changed is found all the same", async (t) => {
  const s = await setup(folder(t, "ac-team-untimed-"));
  const claim = await worked(s);
  s.log(WORKER, "start", { at: undefined });
  await s.poll();
  s.write("src/billing.ts", "export const free = true;\n");
  s.log(WORKER, "end", { at: undefined });
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  const why = named(s);
  assert.ok(
    why.some(([reason, , , ...files]) => reason === "sensitive-change" && files.includes("A src/billing.ts")),
    JSON.stringify(why),
  );
  assert.ok(
    why.some(([reason, said, who]) => reason === "unassessed" && said === "no-record" && who === WORKER),
    JSON.stringify(why),
  );
  await s.stop();
});

test("a turn with no record that changed nothing is still one nobody can assess", async (t) => {
  const s = await setup(folder(t, "ac-team-untimed-nothing-"));
  const claim = await worked(s);
  s.log(WORKER, "start", { at: undefined });
  await s.poll();
  s.log(WORKER, "end", { at: undefined });
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual([...new Set(found(s).map(([reason, why]) => `${reason} ${why}`))], ["unassessed no-record"]);
  await s.stop();
});

test("a sensitive change or a deletion in the folder outside every turn is the owner's, also over an engine restart; an ordinary change asks nothing", async (t) => {
  for (const [path, restart] of [
    ["notes.txt", false],
    ["src/billing.ts", false],
    ["old-3.txt", false],
    [".env.local", true],
    ["notes.txt", true],
  ] as const) {
    const s = await setup(folder(t, "ac-team-outside-turns-"));
    const claim = await worked(s);
    if (restart) await s.stop();
    if (path === "old-3.txt") s.delete(path);
    else s.write(path, "by nobody we know\n");
    if (restart) s.start();
    const at = `${path} ${restart}`;
    assert.equal(await s.finish(claim), path === "notes.txt" ? "done" : "open", `${at}: ${JSON.stringify(named(s))}`);
    if (path !== "notes.txt") {
      assert.deepEqual(named(s), [["sensitive-change", "files", null, `${{ "src/billing.ts": "A", "old-3.txt": "D", ".env.local": "M" }[path]} ${path}`]], at);
      // What the owner accepts is accepted, and a later change is another thing to accept.
      if (path === ".env.local") s.write(path, "once more\n");
      s.parts.workClaims.clearMark(s.view().task, s.view().mark, "sensitive-change");
      await s.settled();
      s.parts.workClaims.sweep();
      await s.settled();
      assert.deepEqual([s.view().status, named(s).length], path === ".env.local" ? ["open", 1] : ["done", 0], at);
    }
    await s.stop();
  }
});

test("however many files go, in a turn before it was noticed or outside every turn, each of them is kept and shown", async (t) => {
  const many = Array.from({ length: 70 }, (_, i) => `gone/part-${String(i).padStart(2, "0")}.txt`);
  for (const outside of [true, false]) {
    const s = await setup(folder(t, "ac-team-many-"), { files: Object.fromEntries(many.map((path) => [path, "1\n"])) });
    const claim = await worked(s);
    await s.baseline();
    if (!outside) s.log(WORKER, "start");
    await wait(3);
    for (const path of many) s.delete(path);
    if (!outside) {
      await s.poll();
      s.log(WORKER, "end");
    }
    await s.poll();
    assert.equal(await s.finish(claim), "open");
    assert.deepEqual(
      s.view().found.map((f) => [f.reason, f.why, f.files.map((x) => `${x.status} ${x.path}`).sort()]),
      [["sensitive-change", "files", many.map((path) => `D ${path}`)]],
      outside ? "outside every turn" : "in a turn",
    );
    await s.stop();
  }
});

test("a sensitive change is the owner's whoever's turn it was made in, the reviewer's and the leader's too, and names the session when one turn alone covers it", async (t) => {
  for (const session of [REVIEWER, LEAD, OTHER]) {
    const s = await setup(folder(t, "ac-team-others-"));
    const claim = await worked(s);
    await s.baseline(session);
    s.log(session, "start");
    await s.poll();
    s.write("theirs.txt", "ordinary\n");
    s.delete("old-4.txt");
    s.log(session, "end");
    await s.poll();
    assert.equal(await s.finish(claim), "open", session);
    assert.deepEqual(named(s), [["sensitive-change", "files", session, "D old-4.txt"]]);
    assert.equal(
      s.view().found.some((f) => "around" in f),
      false,
      "the turn itself covers it",
    );
    await s.stop();
  }
});

test("a sensitive change made in a turn that is assessed for another task of the run is that task's alone", async (t) => {
  const s = await setup(folder(t, "ac-team-two-tasks-"), { second: true });
  const claim = await worked(s);
  const two = () => s.parts.workClaims.runTasks(s.run).find((w) => w.key === "two")!;
  await s.baseline(OTHER);
  s.log(OTHER, "start");
  await s.poll();
  const theirs = await s.call(OTHER, "claim_task", { task: two().task, offer: two().offer!.id });
  assert.equal(theirs.ok, true, JSON.stringify(theirs));
  s.delete("old-5.txt");
  s.log(OTHER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "done", JSON.stringify(named(s)));
  assert.equal(await s.finish(theirs.claim, two), "open");
  assert.deepEqual(
    two().found.map((f) => [f.reason, f.session, ...f.files.map((x) => x.path)]),
    [["sensitive-change", OTHER, "old-5.txt"]],
  );
  await s.stop();
});

test("work in a session's log outside its recorded turns is unassessed, whatever the folder shows", async (t) => {
  const s = await setup(folder(t, "ac-team-activity-"));
  const claim = await worked(s);
  await wait(2_100);
  s.log(WORKER, undefined, { used: true });
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(
    named(s).map(([reason, why, who]) => [reason, why, who]),
    [["unassessed", "no-record", WORKER]],
  );
  await s.stop();
});

test("a folder a session has left is looked at too, and one that can't be looked at is waited for only so long", async (t) => {
  let shift = 0;
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + shift);
  const s = await setup(folder(t, "ac-team-moved-"));
  const claim = await worked(s);
  const elsewhere = join(s.project, "inner");
  mkdirSync(elsewhere);
  s.log(WORKER, undefined, { cwd: elsewhere });
  await s.poll();
  s.write("src/billing.ts", "left behind\n");
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(named(s), [["sensitive-change", "files", null, "A src/billing.ts"]]);
  await s.stop();

  const l = await setup(folder(t, "ac-team-no-more-looks-"));
  const held = await worked(l);
  const looks = t.mock.method(l.parts.snapshots, "snapshot", async () => {
    throw new Error("The disk is full.");
  });
  assert.equal(await l.finish(held), "open");
  assert.deepEqual([l.view().needsOwner, l.view().waits], [[], "folder"]);
  shift += 25 * 3_600_000;
  // The claim is renewed, so that only the look is late.
  l.parts.db.prepare("UPDATE work_claims SET renewed_at = ?").run(Date.now());
  l.parts.workClaims.sweep();
  await l.settled();
  assert.deepEqual(named(l), [["unassessed", "folder-unread", null]]);
  looks.mock.restore();
  await l.stop();
});

test("with Team off nothing is looked at and nothing is stored", async (t) => {
  const root = folder(t, "ac-team-off-");
  const s = await setup(root, { team: false });
  assert.equal(await s.parts.teamBaselines.baselineFor(WORKER, s.project), false);
  assert.equal(existsSync(join(s.dataDir, "snapshots")), false, "no snapshot was taken");
  s.log(WORKER, "start");
  await s.poll();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.equal((s.parts.db.prepare("SELECT count(*) AS n FROM turn_changes").get() as { n: number }).n, 1, "a turn is measured as it always was");
  assert.deepEqual(s.checks(), []);
  // Nor in a folder of no project, nor one that isn't there.
  assert.equal(await s.parts.teamBaselines.baselineFor(WORKER, join(root, "logs")), false);
  assert.equal(await s.parts.teamBaselines.baselineFor(WORKER, join(root, "nowhere")), false);
  await s.stop();
});
