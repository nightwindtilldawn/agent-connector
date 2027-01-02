// A file that leaves a folder with its branch wasn't deleted (src/branch-files.ts). Seen in a run of real sessions: a
// worker built one task on a branch, then began the next one's branch from `main` in the same worktree. The first task's
// files left the folder, were called deleted, and both tasks waited for the owner.
// Real repositories, snapshots and logs in temporary folders. No agent is started.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { headMark, leftBehind } from "../src/branch-files.ts";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { folder, found, git, setup, WORKER, wait } from "./team-baselines-setup.ts";

/** A repository on `main` with two files, and a store of snapshots beside it. */
function world(t: TestContext) {
  const root = folder(t, "ac-branch-files-");
  const project = join(root, "project");
  mkdirSync(project);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  };
  const on = (...args: string[]) => git(project, ...args);
  on("init", "-q", "-b", "main");
  on("config", "user.email", "test@example.invalid");
  on("config", "user.name", "Test");
  const commit = (said: string) => {
    on("add", "-A");
    on("commit", "-qm", said);
  };
  write("readme.txt", "read\n");
  write("old.txt", "old\n");
  commit("first");
  const shots = new WorkspaceSnapshots(join(root, "data"));
  /** What `then` does to the folder's files: those that are gone, of them those that went with their branch, and what was committed on a branch it left. */
  const after = async (then: () => void) => {
    const [before, from] = [await shots.snapshot(project), headMark(project)];
    then();
    const changed = await shots.changed(project, before, await shots.snapshot(project));
    const gone = changed.filter((f) => f.status === "D").map((f) => f.path);
    const left = await shots.leftBehind(project, before, { from, to: headMark(project) }, changed);
    return { gone, went: [...left.went].sort(), committed: left.committed.map((f) => `${f.status} ${f.old ? `${f.old} > ` : ""}${f.path}`) };
  };
  return { project, write, on, commit, after };
}

test("a file that is committed on a branch leaves the folder with it, and wasn't deleted", async (t) => {
  const w = world(t);
  w.on("switch", "-qc", "one");
  w.write("src/one.js", "one\n");
  w.write("docs/with space é.md", "one\r\ntwo\r\n");
  w.commit("one");
  assert.deepEqual(await w.after(() => w.on("switch", "-q", "main")), {
    gone: ["docs/with space é.md", "src/one.js"],
    went: ["docs/with space é.md", "src/one.js"],
    committed: [],
  });
  // Back, and on to another branch from `main`, as a worker with two tasks goes. The next one's branch has commits of its own.
  w.on("switch", "-q", "one");
  const next = await w.after(() => {
    w.on("switch", "-qc", "two", "main");
    w.write("other.js", "a file of another length altogether, so that nothing takes one for the other\n".repeat(4));
    w.commit("two");
  });
  assert.deepEqual(next.went, ["docs/with space é.md", "src/one.js"]);
});

test("a file seen before it was committed counts by what it held then", async (t) => {
  const w = world(t);
  w.on("switch", "-qc", "one");
  w.write("src/one.js", "one\n");
  const went = await w.after(() => {
    w.commit("one");
    w.on("switch", "-q", "main");
  });
  assert.deepEqual(went, { gone: ["src/one.js"], went: ["src/one.js"], committed: [] });
  // Changed after the look and before its commit: nobody deleted it, and that it was changed is told.
  w.on("switch", "-qc", "two");
  w.write("src/two.js", "two\n");
  const changed = await w.after(() => {
    w.write("src/two.js", "two, otherwise\n");
    w.commit("two");
    w.on("switch", "-q", "main");
  });
  assert.deepEqual(changed, { gone: ["src/two.js"], went: ["src/two.js"], committed: ["A src/two.js"] });
  // Changed and never committed, and the change dropped with the branch: what the folder held isn't anywhere now.
  w.on("switch", "-q", "two");
  w.write("src/two.js", "two, a third way\n");
  assert.deepEqual(await w.after(() => w.on("switch", "-qf", "main")), { gone: ["src/two.js"], went: [], committed: [] });
});

test("what was committed on a branch before it was left is told, with a file no look ever saw", async (t) => {
  const w = world(t);
  const seen = await w.after(() => {
    w.on("switch", "-qc", "one");
    w.write("billing/prices.js", "1\n");
    w.on("rm", "-q", "old.txt");
    w.commit("one");
    w.on("switch", "-qc", "two", "main");
  });
  assert.deepEqual(seen, { gone: [], went: [], committed: ["A billing/prices.js", "D old.txt"] });
});

test("a deletion stays one: of a file nothing else has, by a commit, of a file from the line that is checked out, and with the branch that had it", async (t) => {
  const w = world(t);
  w.write("scratch.txt", "never committed\n");
  assert.deepEqual((await w.after(() => rmSync(join(w.project, "scratch.txt")))).went, [], "nothing else has it");
  assert.deepEqual((await w.after(() => rmSync(join(w.project, "old.txt")))).went, [], "deleted in the folder");
  w.on("checkout", "-q", "--", "old.txt");
  w.on("switch", "-qc", "one");
  w.write("src/one.js", "one\n");
  w.commit("one");
  const removed = await w.after(() => {
    w.on("rm", "-q", "src/one.js");
    w.on("commit", "-qm", "away");
  });
  assert.deepEqual(removed, { gone: ["src/one.js"], went: [], committed: ["D src/one.js"] }, "deleted by a commit, though a branch's history has it");
  w.on("revert", "--no-edit", "HEAD");
  // A branch from `main` that deletes a file `main` has: `one` still has it, and it is a deletion all the same.
  const other = await w.after(() => {
    w.on("switch", "-qc", "two", "main");
    w.on("rm", "-q", "old.txt");
    w.on("commit", "-qm", "two");
  });
  assert.deepEqual(other, { gone: ["old.txt", "src/one.js"], went: ["src/one.js"], committed: ["D old.txt"] });
  w.on("switch", "-q", "one");
  const dropped = await w.after(() => {
    w.on("switch", "-q", "main");
    w.on("branch", "-D", "one");
  });
  assert.deepEqual(dropped.went, [], "the branch went too, and with it all that had the file");
});

// Both found by the independent review of 2 January 2027: the same content somewhere in a branch's history is no proof.
test("a deletion stays one where a branch's history has the very same file", async (t) => {
  const w = world(t);
  w.on("switch", "-qc", "other");
  w.write("src/one.js", "one\n");
  w.commit("one");
  w.on("branch", "kept");
  const left = await w.after(() => {
    w.on("rm", "-q", "src/one.js");
    w.on("commit", "-qm", "away");
    w.on("switch", "-q", "main");
  });
  assert.deepEqual(left, { gone: ["src/one.js"], went: [], committed: ["D src/one.js"] }, "deleted on its branch by a commit, and the branch left then");
  w.write("src/one.js", "one\n");
  const copy = await w.after(() => rmSync(join(w.project, "src/one.js")));
  assert.deepEqual(copy, { gone: ["src/one.js"], went: [], committed: [] }, "a copy nobody committed here");
  w.write("src/one.js", "one\n");
  const around = await w.after(() => {
    rmSync(join(w.project, "src/one.js"));
    w.on("switch", "-q", "kept");
    w.on("switch", "-q", "main");
  });
  assert.deepEqual(around, { gone: ["src/one.js"], went: [], committed: [] }, "the same copy, with a visit to the branch that has the file");
  w.on("switch", "-q", "kept");
  const between = await w.after(() => {
    w.on("switch", "-qc", "third");
    w.on("rm", "-q", "src/one.js");
    w.on("commit", "-qm", "away");
    w.on("switch", "-q", "main");
  });
  assert.deepEqual(between.committed, ["D src/one.js"], "deleted on a branch in between: its own kept it, and the deletion is told");
});

// Found by the second independent review of 2 January 2027: the branch that is checked out at the later look was taken to
// be shown by the folder. A file that came in with it and was deleted there is in neither look.
test("a file that came in between two looks and was deleted there is told, on the branch that stays checked out", async (t) => {
  const w = world(t);
  const has = (path: string, branch: string, base = "main") => {
    w.on("switch", "-qc", branch, base);
    w.write(path, `${path}\n`.repeat(3));
    w.commit(path);
    w.on("switch", "-q", "main");
  };
  for (const name of ["a", "b", "c", "d", "e"]) has(`${name}/file.js`, name);
  const away = (path: string) => {
    w.on("rm", "-q", path);
    w.on("commit", "-qm", "away");
  };
  const none = { gone: [], went: [] };
  const left = await w.after(() => {
    w.on("switch", "-q", "a");
    away("a/file.js");
  });
  assert.deepEqual(left, { ...none, committed: ["D a/file.js"] }, "by a commit");
  w.on("switch", "-q", "main");
  assert.deepEqual(
    await w.after(() => {
      w.on("switch", "-q", "b");
      rmSync(join(w.project, "b/file.js"));
    }),
    { ...none, committed: ["D b/file.js"] },
    "from the folder alone",
  );
  // It stays told only once: it was missing at the first of these looks already, and then its deletion is committed.
  assert.deepEqual(await w.after(() => w.on("commit", "-qam", "away")), { ...none, committed: [] });
  w.on("switch", "-q", "main");
  // The same with no other branch checked out: a merge brings it in.
  const merged = await w.after(() => {
    w.on("merge", "-q", "--no-edit", "c");
    away("c/file.js");
  });
  assert.deepEqual(merged, { ...none, committed: ["D c/file.js"] }, "after a merge that only moved the branch on");
  const within = await w.after(() => {
    w.on("merge", "-q", "--no-ff", "--no-commit", "d");
    w.on("rm", "-qf", "d/file.js", "old.txt");
    w.on("commit", "-qm", "takes d in");
  });
  assert.deepEqual(within.gone, ["old.txt"]);
  assert.deepEqual(within.committed, ["D old.txt"], "what every branch of a merge had, and not what it just didn't take");
  // Its own branch is gone from the folder with a file that the branch it is on by then takes in, and deletes.
  w.on("switch", "-q", "e");
  const taken = await w.after(() => {
    w.on("switch", "-q", "main");
    w.on("merge", "-q", "--no-edit", "e");
    away("e/file.js");
  });
  assert.deepEqual(taken.committed, ["D e/file.js"]);
});

// Found by the third independent review of 2 January 2027: both looks held the same file, and the branch that stays
// checked out had it otherwise until a commit made here. Only its deletions were looked for.
test("what a commit made here changes on the branch that stays checked out is told where the folder doesn't show it", async (t) => {
  const w = world(t);
  const text = (n: number) => `${"a line that stays as it is\n".repeat(5)}price ${n}\n`;
  w.write("pay.js", text(1));
  w.commit("pay");
  for (const name of ["a", "b", "c", "d", "e"]) w.on("branch", name);
  w.write("pay.js", text(2));
  w.write("new.js", "only on main until now\n".repeat(3));
  w.commit("main goes on");
  const on = (branch: string, then: () => void) => {
    w.on("switch", "-qf", "main");
    return w.after(() => {
      w.on("switch", "-q", branch);
      then();
    });
  };
  const told = (committed: string[]) => ({ gone: [], went: [], committed });
  const same = await on("a", () => {
    w.write("pay.js", text(2));
    w.write("new.js", "only on main until now\n".repeat(3));
    w.commit("the same as on main");
  });
  assert.deepEqual(same, told(["A new.js", "M pay.js"]));
  // The branch says it also where the folder alone was put back, with no other branch in between.
  const back = await w.after(() => {
    w.write("pay.js", text(3));
    w.commit("three");
    w.write("pay.js", text(2));
  });
  assert.deepEqual(back, told(["M pay.js"]));
  // Others had committed it: it only comes in.
  assert.deepEqual(await on("b", () => w.on("merge", "-q", "--no-edit", "main")), told([]), "moved on to main");
  const merged = await on("c", () => {
    w.write("own.js", "its own\n");
    w.commit("own");
    w.on("merge", "-q", "--no-edit", "main");
  });
  assert.deepEqual(merged, told([]), "main merged in");
  // The branch had it before, and its commit is only put on another base. The folder shows it: main hasn't it.
  assert.deepEqual(await on("c", () => w.on("rebase", "-q", "main")), told([]));
  assert.deepEqual(await w.after(() => w.on("commit", "-q", "--allow-empty", "-m", "nothing")), told([]));
  // Made in the folder before the first look, and committed since, here or on a branch of its own.
  w.on("switch", "-qf", "main");
  w.write("pay.js", text(4));
  const carried = await w.after(() => {
    w.on("switch", "-qc", "carried");
    w.commit("four");
  });
  assert.deepEqual(carried, told([]));
  w.write("pay.js", text(5));
  assert.deepEqual(await w.after(() => w.commit("five")), told([]));
  // What the folder shows isn't told a second time.
  const shown = await w.after(() => {
    w.write("pay.js", text(6));
    w.commit("six");
  });
  assert.deepEqual(shown, told([]));
  // A file under another name: of both its names, or gone when that is taken out too.
  w.on("switch", "-qf", "d");
  w.write("keys/one.js", "a file with a name that matters\n".repeat(4));
  w.commit("with a key");
  w.on("branch", "-f", "e");
  const named = await on("d", () => {
    w.on("mv", "keys/one.js", "plain.js");
    w.on("commit", "-qm", "renamed");
  });
  assert.deepEqual(named.committed, ["R keys/one.js > plain.js"]);
  const taken = await on("e", () => {
    w.on("mv", "keys/one.js", "plain.js");
    w.on("commit", "-qm", "renamed");
    w.on("rm", "-q", "plain.js");
    w.on("commit", "-qm", "away");
  });
  assert.ok(taken.committed.includes("D keys/one.js"), taken.committed.join());
});

test("what was made here and taken out again, put back, or deleted before and only replayed isn't told as a deletion", async (t) => {
  const w = world(t);
  const made = await w.after(() => {
    w.on("switch", "-qc", "one");
    w.write("tmp.js", "only for a moment\n");
    w.commit("made");
    w.on("mv", "tmp.js", "moved.js");
    w.on("commit", "-qm", "moved");
    w.on("rm", "-q", "moved.js");
    w.on("commit", "-qm", "away");
  });
  assert.deepEqual(made, { gone: [], went: [], committed: [] });
  const back = await w.after(() => {
    w.on("rm", "-q", "old.txt");
    w.on("commit", "-qm", "away");
    w.on("revert", "--no-edit", "HEAD");
    w.on("rm", "-q", "readme.txt");
    w.on("commit", "-qm", "away");
    w.on("reset", "-q", "--hard", "HEAD~1");
  });
  assert.deepEqual(back, { gone: [], went: [], committed: [] });
  // Deleted before the first of these looks. Then its commit is written again, and put on a base that has the file.
  w.on("rm", "-q", "old.txt");
  w.on("commit", "-qm", "away");
  const again = await w.after(() => {
    w.write("more.txt", "more\n");
    w.on("add", "-A");
    w.on("commit", "-q", "--amend", "--no-edit");
  });
  assert.deepEqual(again, { gone: [], went: [], committed: [] });
  w.on("switch", "-q", "main");
  w.write("main.txt", "main\n");
  w.commit("main");
  w.on("switch", "-q", "one");
  assert.deepEqual(await w.after(() => w.on("rebase", "-q", "main")), { gone: [], went: [], committed: [] });
  // One that the same commit deletes now is new.
  const amended = await w.after(() => {
    w.on("rm", "-q", "main.txt");
    w.on("commit", "-q", "--amend", "--no-edit");
  });
  assert.deepEqual(amended, { gone: ["main.txt"], went: [], committed: ["D main.txt"] });
});

test("a branch that is moved onto another, or takes one in, before it is left shows no deletion", async (t) => {
  const w = world(t);
  w.on("switch", "-qc", "one");
  w.write("src/one.js", "one\n");
  w.commit("one");
  w.on("switch", "-q", "main");
  w.write("main.txt", "main\n");
  w.commit("main");
  w.on("switch", "-q", "one");
  const rebased = await w.after(() => {
    w.on("rebase", "-q", "main");
    w.on("switch", "-q", "main");
  });
  assert.deepEqual(rebased, { gone: ["src/one.js"], went: ["src/one.js"], committed: ["A main.txt"] });
});

test("where git can't say what happened nothing is said to have gone with a branch", async (t) => {
  const plain = folder(t, "ac-branch-files-none-");
  const held = async (paths: readonly string[]) => new Map(paths.map((p) => [p, ["0"]] as const));
  assert.equal(headMark(plain), null, "no repository");
  const w = world(t);
  const other = world(t);
  w.on("switch", "-qc", "one");
  w.write("src/one.js", "one\n");
  w.commit("one");
  const ids = new Map([["src/one.js", [String(git(w.project, "rev-parse", "one:src/one.js")).trim()]]]);
  const from = headMark(w.project);
  w.on("switch", "-q", "main");
  const marks = { from, to: headMark(w.project) };
  const away = (path: string) => ({ status: "D", path }) as const;
  const went = async (of: typeof marks, gone = ["src/one.js"], ms?: number) => [...(await leftBehind(w.project, of, gone.map(away), async () => ids, ms)).went];
  assert.deepEqual(await went(marks), ["src/one.js"]);
  for (const unknown of [
    { from: null, to: marks.to },
    { from, to: null },
  ])
    assert.deepEqual(await went(unknown), [], "one of the looks knows of no record");
  assert.deepEqual(await went(marks, ["src/one.js\nreadme.txt"]), [], "a name that can't be asked about");
  await assert.rejects(went(marks, undefined, 1), "not in time");
  await assert.rejects(leftBehind(other.project, marks, [], held), /written anew/, "another checkout's record");
  // Git's record is written anew, as when its old lines are cleared away: what happened between the looks isn't known.
  const log = join(w.project, ".git", "logs", "HEAD");
  const text = readFileSync(log, "utf8");
  writeFileSync(log, text.slice(text.indexOf("\n") + 1));
  await assert.rejects(leftBehind(w.project, { from, to: headMark(w.project) }, [], held), /written anew|followed/);
  writeFileSync(log, text);
  appendFileSync(log, "something else\n");
  assert.equal(headMark(w.project), null, "a line that is none of git's");
});

test("a linked worktree is judged by its own record, in a folder of it too", async (t) => {
  const w = world(t);
  const tree = join(dirname(w.project), "tree");
  w.on("worktree", "add", "-q", "-b", "one", tree);
  mkdirSync(join(tree, "part"));
  writeFileSync(join(tree, "part", "one.js"), "one\n");
  git(tree, "add", "-A");
  git(tree, "commit", "-qm", "one");
  const from = headMark(join(tree, "part"));
  const ids = new Map([["one.js", [String(git(tree, "rev-parse", "one:part/one.js")).trim()]]]);
  w.on("switch", "-qc", "elsewhere");
  assert.equal(headMark(tree), from, "what the main checkout does isn't the worktree's");
  mkdirSync(join(tree, "part", "kept"));
  git(tree, "switch", "-q", "--detach", "main");
  const left = await leftBehind(join(tree, "part"), { from, to: headMark(tree) }, [{ status: "D", path: "one.js" }], async () => ids);
  assert.deepEqual([...left.went], ["one.js"]);
});

/** A worker's task, seen on its branch, and then the next one's branch from `main`. `before`: what it does on the first before it goes. */
async function goesOn(t: TestContext, how: { before?: (s: World) => void; after?: (s: World) => void; restart?: true }) {
  const s = await setup(folder(t, "ac-team-branches-"), { files: { "kept.txt": "kept\n" }, repository: "project", tree: true });
  const main = String(git(s.project, "branch", "--show-current")).trim();
  // Somebody else's branch, with a file of its own.
  git(s.project, "switch", "-qc", "has-more");
  s.write("more.txt", "more\n");
  git(s.project, "add", "more.txt");
  git(s.project, "commit", "-qm", "more");
  git(s.project, "switch", "-q", main);
  const claim = await s.claim();
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  git(s.project, "switch", "-qc", "task-one");
  s.write("src/one.js", "one\n");
  git(s.project, "add", "src/one.js");
  git(s.project, "commit", "-qm", "one");
  // Its folder is looked at now, as it is when a session is offered another task.
  await s.baseline();
  if (how.restart) {
    // The turn goes on meanwhile, and is compared from the looks at the folder on both sides.
    await s.stop();
    await s.start();
  }
  how.before?.(s);
  git(s.project, "switch", "-qc", "task-two", main);
  how.after?.(s);
  await wait(2);
  s.log(WORKER, "end");
  await s.poll();
  const end = await s.finish(claim);
  const its = found(s);
  await s.stop();
  return [end, its];
}
type World = Awaited<ReturnType<typeof setup>>;
const away =
  (path: string, said = "away") =>
  (s: World) => {
    git(s.project, "rm", "-q", path);
    git(s.project, "commit", "-qm", said);
  };

test("a worker that goes from its task's branch to another completes the task without the owner", async (t) => {
  assert.deepEqual(await goesOn(t, {}), ["done", []]);
});

test("what it deleted on either branch, or changed on the first that is the owner's to see, still waits for the owner", async (t) => {
  assert.deepEqual(await goesOn(t, { after: away("kept.txt") }), ["open", [["sensitive-change", "files", "D kept.txt deleted"]]]);
  assert.deepEqual(await goesOn(t, { before: away("src/one.js") }), ["open", [["sensitive-change", "files", "D src/one.js deleted"]]]);
  const other = (s: World) => {
    git(s.project, "switch", "-q", "has-more");
    away("more.txt")(s);
  };
  assert.deepEqual(await goesOn(t, { after: other }), ["open", [["sensitive-change", "files", "D more.txt deleted"]]], "on a branch that stays checked out");
  const pays = (s: World) => {
    s.write("billing/prices.js", "1\n");
    git(s.project, "add", "billing/prices.js");
    git(s.project, "commit", "-qm", "prices");
  };
  assert.deepEqual(await goesOn(t, { before: pays }), ["open", [["sensitive-change", "files", "A billing/prices.js billing"]]]);
});

test("a change committed on another branch waits for the owner though the folder held the same before, over a restart too", async (t) => {
  for (const restart of [false, true]) {
    const root = folder(t, "ac-team-same-");
    const s = await setup(root, { files: { "billing/prices.js": "2\n" }, repository: "project", tree: true });
    // A branch on which the file says something else, made in a folder of its own: nothing changes in the project's.
    const beside = join(root, "beside");
    git(s.project, "worktree", "add", "-q", "-b", "feature", beside);
    writeFileSync(join(beside, "billing", "prices.js"), "1\n");
    git(beside, "commit", "-qam", "other prices");
    git(beside, "switch", "-q", "--detach");
    const claim = await s.claim();
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    await s.baseline();
    if (restart) await s.stop();
    git(s.project, "switch", "-q", "feature");
    writeFileSync(join(s.project, "billing", "prices.js"), "2\n");
    git(s.project, "commit", "-qam", "prices on the feature");
    if (restart) await s.start();
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    assert.deepEqual([await s.finish(claim), found(s)], ["open", [["sensitive-change", "files", "M billing/prices.js billing"]]], `restart: ${restart}`);
    await s.stop();
  }
});

test("the looks on both sides of an engine restart are compared by where git's record stood at each", async (t) => {
  assert.deepEqual(await goesOn(t, { restart: true }), ["done", []], "left with its branch");
  assert.deepEqual(
    await goesOn(t, { restart: true, before: away("src/one.js") }),
    ["open", [["sensitive-change", "files", "D src/one.js deleted"]]],
    "deleted there first",
  );
});
