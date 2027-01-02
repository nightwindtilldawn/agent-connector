// A file that leaves a folder with its branch wasn't deleted (src/branch-files.ts). Seen in a run of real sessions: a
// worker built one task on a branch, then began the next one's branch from `main` in the same worktree. The first task's
// files left the folder, were called deleted, and both tasks waited for the owner.
// Real repositories, snapshots and logs in temporary folders. No agent is started.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { wentWithBranch } from "../src/branch-files.ts";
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
  /** What `then` does to the folder's files, as the store tells it: those that are gone, and of them those that went with their branch. */
  const after = async (then: () => void) => {
    const before = await shots.snapshot(project);
    then();
    const gone = (await shots.changed(project, before, await shots.snapshot(project))).filter((f) => f.status === "D").map((f) => f.path);
    return { gone, went: [...(await shots.wentWithBranch(project, before, gone))].sort() };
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
  assert.deepEqual(went, { gone: ["src/one.js"], went: ["src/one.js"] });
  // Changed after the look and before its commit: what the folder held isn't anywhere now.
  w.on("switch", "-qc", "two");
  w.write("src/two.js", "two\n");
  const lost = await w.after(() => {
    w.write("src/two.js", "two, otherwise\n");
    w.commit("two");
    w.on("switch", "-q", "main");
  });
  assert.deepEqual(lost, { gone: ["src/two.js"], went: [] });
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
  assert.deepEqual(removed, { gone: ["src/one.js"], went: [] }, "deleted by a commit, though a branch's history has it");
  w.on("revert", "--no-edit", "HEAD");
  // A branch from `main` that deletes a file `main` has: `one` still has it, and it is a deletion all the same.
  const other = await w.after(() => {
    w.on("switch", "-qc", "two", "main");
    w.on("rm", "-q", "old.txt");
    w.on("commit", "-qm", "two");
  });
  assert.deepEqual(other, { gone: ["old.txt", "src/one.js"], went: ["src/one.js"] });
  w.on("switch", "-q", "one");
  const dropped = await w.after(() => {
    w.on("switch", "-q", "main");
    w.on("branch", "-D", "one");
  });
  assert.deepEqual(dropped.went, [], "the branch went too, and with it all that had the file");
});

test("where git can't say, a file that is gone is gone", async (t) => {
  const plain = folder(t, "ac-branch-files-none-");
  assert.deepEqual([...(await wentWithBranch(plain, [{ path: "a.txt", ids: ["0"] }]))], [], "no repository");
  const w = world(t);
  w.on("switch", "-qc", "one");
  w.write("src/one.js", "one\n");
  w.commit("one");
  const before = { path: "src/one.js", ids: [String(git(w.project, "rev-parse", "one:src/one.js")).trim()] };
  w.on("switch", "-q", "main");
  assert.deepEqual([...(await wentWithBranch(w.project, [before]))], ["src/one.js"]);
  assert.deepEqual([...(await wentWithBranch(w.project, [before], 1))], [], "not in time");
  assert.deepEqual([...(await wentWithBranch(w.project, [{ ...before, path: "src/one.js\nreadme.txt" }]))], [], "a name that can't be asked about");
});

test("a worker that goes from its task's branch to another completes the task without the owner, and one that deletes a file there doesn't", async (t) => {
  for (const deletes of [false, true]) {
    const s = await setup(folder(t, "ac-team-branches-"), { files: { "kept.txt": "kept\n" }, repository: "project", tree: true });
    const main = String(git(s.project, "branch", "--show-current")).trim();
    const claim = await s.claim();
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    git(s.project, "switch", "-qc", "task-one");
    s.write("src/one.js", "one\n");
    git(s.project, "add", "src/one.js");
    git(s.project, "commit", "-qm", "one");
    // Its folder is looked at now, as it is when a session reports a task as done or is offered another.
    await s.baseline();
    git(s.project, "switch", "-qc", "task-two", main);
    if (deletes) {
      git(s.project, "rm", "-q", "kept.txt");
      git(s.project, "commit", "-qm", "two");
    }
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    assert.equal(await s.finish(claim), deletes ? "open" : "done", JSON.stringify(s.view().found));
    assert.deepEqual(found(s), deletes ? [["sensitive-change", "files", "D kept.txt deleted"]] : []);
    await s.stop();
  }
});
