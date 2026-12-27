// A lock that git left on a snapshot store's index (src/workspace-snapshots.ts). Git writes `<index>.lock` while it
// changes the index. When git is ended in the middle, as when the engine stops or a command runs out of time, the lock
// stays and every later snapshot of that folder fails. The store takes such a leftover off by itself, and only what is
// surely one: its own index's lock, seen unchanged for longer than a snapshot's git command may run, whose possible
// writers have all ended, and that no program has open. It is deleted through one handle that first says it is the
// file that was watched. A lock in use, a lock of the project's own repository and every other file stay as they are.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { blockerRecovery, blockerSaid, firstLine } from "../src/team-baselines.ts";
import { gitPrograms, gitProgramsIn, SnapshotLocked, STALE_LOCK_MS, WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { folderBlockAs } from "../web/src/team-view.ts";
import { folder, OTHER, setup, WORKER } from "./team-baselines-setup.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-connector-snapshot-locks-")));
const stores: WorkspaceSnapshots[] = [];
after(async () => {
  await Promise.all(stores.map((s) => s.settled()));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A lock is removed on Windows alone: only there does a move say that no program has the file open. */
const windows = process.platform === "win32";
const HOUR = 60 * 60 * 1000;

/** What a test may set of a store: how long a lock must have been seen, which git programs are said to run, and what deletes a lock. */
type Removes = (path: string, id: unknown) => Promise<"removed" | "held" | "gone" | "changed" | "unknown">;
type Inside = { staleLockMs: number; gitPrograms: (() => Promise<Set<number> | null>) | null; removeLock: Removes };
const inside = (s: WorkspaceSnapshots) => s as unknown as Inside;

/**
 * A workspace with a store of its own, and where that store keeps its index, its lock and its git folder. `running`:
 * the git programs that are said to run, for the test to change. No lock has to wait to be a leftover.
 */
function fresh(name: string) {
  const ws = join(root, name, "ws");
  const data = join(root, name, "data");
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "a.ts"), "one\n");
  const snapshots = new WorkspaceSnapshots(data);
  stores.push(snapshots);
  const running = new Set<number>();
  inside(snapshots).staleLockMs = 0;
  inside(snapshots).gitPrograms = async () => new Set(running);
  return { ws, data, snapshots, running, ...storeOf(data, ws) };
}
/** The files of a workspace's store, as the store names them. */
function storeOf(data: string, ws: string) {
  const id = createHash("sha1").update(resolve(ws).toLowerCase()).digest("hex").slice(0, 16);
  const index = join(data, "snapshots", `${id}.index`);
  return { index, lock: `${index}.lock`, lockName: `${id}.index.lock`, gitDir: join(data, "snapshots", `${id}.git`), dir: join(data, "snapshots") };
}
/** A file made to look as if it was last written that long ago, or that far ahead. */
const dated = (file: string, ms: number) => {
  const at = new Date(Date.now() - ms);
  utimesSync(file, at, at);
};
const whole = (s: WorkspaceSnapshots, ws: string) => s.snapshot(ws, { whole: true });
const lockedAs = (lock: SnapshotLocked["lock"]) => (error: unknown) => error instanceof SnapshotLocked && error.lock === lock;
/** What a recovery may leave in the stores' folder: nothing by the lock's name. */
const traces = (dir: string) => readdirSync(dir).filter((name) => name.includes(".lock"));

/**
 * A real git command that holds the lock on a store's index until its input ends, and then writes the index. It runs
 * in the workspace, as a snapshot's commands find it: this one looks for the files it knows from where it stands.
 */
async function gitHolding(store: ReturnType<typeof storeOf>, ws: string) {
  const env = { ...process.env, GIT_DIR: store.gitDir, GIT_WORK_TREE: ws, GIT_INDEX_FILE: store.index };
  const blob = execFileSync("git", ["ls-files", "-s"], { env, encoding: "utf8", windowsHide: true }).split(/\s+/)[1];
  const child: ChildProcess = spawn("git", ["update-index", "--index-info"], { cwd: ws, env, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  const over = new Promise<number | null>((done) => child.on("close", done));
  for (let i = 0; i < 500 && !existsSync(store.lock); i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.ok(existsSync(store.lock), "git wrote its lock");
  return {
    pid: child.pid as number,
    /** Git is told one more entry, and that there is no more: it writes the index and puts its lock in its place. */
    async end() {
      child.stdin?.end(`100644 ${blob} 0\tsrc/written-under-lock.ts\n`);
      return over;
    },
    entries: () => execFileSync("git", ["ls-files", "--cached"], { env, encoding: "utf8", windowsHide: true }).split("\n").filter(Boolean),
  };
}

test("a lock that an ended git command left on the store's index is taken off once it was seen long enough, and snapshots go on", {
  skip: !windows,
}, async () => {
  const { ws, snapshots, lock, dir } = fresh("leftover");
  const first = await whole(snapshots, ws);
  assert.equal(existsSync(lock), false, "git takes its own lock away when it is done");
  // Git was ended in the middle: its lock is there. However old the file says it is, it was only just seen.
  inside(snapshots).staleLockMs = STALE_LOCK_MS;
  writeFileSync(lock, "");
  dated(lock, 24 * HOUR);
  writeFileSync(join(ws, "src", "a.ts"), "two\n");
  for (let i = 0; i < 3; i++) {
    await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
    assert.equal(existsSync(lock), true, "a lock that was seen for less than a minute stays");
  }
  // Seen long enough, the same file, with none of the git programs of then still running and nothing holding it.
  inside(snapshots).staleLockMs = 0;
  const second = await whole(snapshots, ws);
  assert.notEqual(second, first, "the snapshot holds the file as it is now");
  assert.deepEqual(
    (await snapshots.changed(ws, first, second)).map((f) => [f.status, f.path]),
    [["M", "src/a.ts"]],
  );
  assert.deepEqual(traces(dir), [], "nothing of the lock is left");
  // One that measures a turn (not `whole`) is helped the same way: it gets no word of a lock that is being watched,
  // and at its next snapshot the leftover is gone.
  writeFileSync(lock, "");
  writeFileSync(join(ws, "src", "a.ts"), "three\n");
  await snapshots.snapshot(ws).catch(() => {});
  assert.equal(existsSync(lock), true, "seen once: it stays");
  assert.notEqual(await snapshots.snapshot(ws), second);
  assert.deepEqual(traces(dir), []);
});

test("a lock that a running git command holds stays, and git still writes its index and takes the lock away itself", { skip: !windows }, async () => {
  const { ws, snapshots, running, ...store } = fresh("held");
  const first = await whole(snapshots, ws);
  const git = await gitHolding(store, ws);
  try {
    assert.equal((await gitPrograms())?.has(git.pid), true, "the list of the git programs that run has the one that holds the lock");
    dated(store.lock, 24 * HOUR);
    writeFileSync(join(ws, "src", "a.ts"), "two\n");
    // The list as it really is: the program that holds the lock ran when the lock was first seen, and still runs.
    inside(snapshots).gitPrograms = gitPrograms;
    await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
    for (let i = 0; i < 3; i++) await assert.rejects(whole(snapshots, ws), lockedAs("running"));
    assert.deepEqual(traces(store.dir), [store.lockName], "the lock is where it was");
    // Were none of them known to run any more, the lock still couldn't be deleted while git has it open.
    inside(snapshots).gitPrograms = async () => new Set(running);
    for (let i = 0; i < 3; i++) await assert.rejects(whole(snapshots, ws), lockedAs("held"));
    assert.deepEqual(traces(store.dir), [store.lockName]);
    // Who measures a turn gets no word of a lock, and takes none off either.
    await snapshots.snapshot(ws).catch(() => {});
    assert.equal(existsSync(store.lock), true);
  } finally {
    assert.equal(await git.end(), 0, "git ended well: its lock was left alone, so it could put its index in place");
  }
  assert.ok(git.entries().includes("src/written-under-lock.ts"), "what git wrote under its lock is in the index");
  assert.equal(existsSync(store.lock), false, "git took its own lock away");
  assert.notEqual(await whole(snapshots, ws), first);
});

test("a lock stays while a git program that ran when it was first seen still runs, also one that no longer has the lock open", { skip: !windows }, async () => {
  // A git command that outlived the one that started it closes its lock right before it puts it in the index's
  // place. Between the two nothing has the lock open. What keeps it is that its writer still runs.
  const { ws, snapshots, lock, running, dir } = fresh("writer-alive");
  await whole(snapshots, ws);
  running.add(4242).add(77);
  writeFileSync(lock, "the index as the writer wrote it");
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  running.delete(77);
  running.add(9001); // one that began later can't have written it
  for (let i = 0; i < 4; i++) {
    await assert.rejects(whole(snapshots, ws), lockedAs("running"));
    assert.equal(readFileSync(lock, "utf8"), "the index as the writer wrote it");
    assert.equal(traces(dir).length, 1);
  }
  // The writer ended without taking its lock away: now it is a leftover, whatever else runs.
  running.delete(4242);
  running.add(9002);
  await whole(snapshots, ws);
  assert.deepEqual(traces(dir), []);
});

test("a lock that was written again or replaced since it was first seen is watched anew", { skip: !windows }, async () => {
  const { ws, snapshots, lock, dir } = fresh("replaced");
  await whole(snapshots, ws);
  writeFileSync(lock, "");
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  // Its writer wrote into it since: not the file as it was seen.
  writeFileSync(lock, "more");
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  assert.equal(readFileSync(lock, "utf8"), "more");
  // Another command's lock stands in its place, with the same in it.
  rmSync(lock);
  await new Promise((ok) => setTimeout(ok, 20));
  writeFileSync(lock, "more");
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  assert.equal(readFileSync(lock, "utf8"), "more");
  // Only its time changed, to one that is yet to come.
  dated(lock, -HOUR);
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  assert.equal(existsSync(lock), true);
  // Unchanged from one look to the next: a leftover.
  await whole(snapshots, ws);
  assert.deepEqual(traces(dir), []);
});

test("only the lock on the store's own index is ever taken off: no lock of the project's repository, of another store or beside it", {
  skip: !windows,
}, async () => {
  const { ws, data, snapshots, lock, gitDir, dir } = fresh("unrelated");
  const other = join(root, "unrelated", "other");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "b.ts"), "b\n");
  // The project is a repository of its own, and git was once ended in the middle there too.
  execFileSync("git", ["init", "-q", ws], { windowsHide: true });
  await whole(snapshots, ws);
  await whole(snapshots, other);
  mkdirSync(join(dir, "leftover-kept"));
  const others = [
    join(ws, ".git", "index.lock"),
    join(ws, ".git", "HEAD.lock"),
    join(ws, "src", "index.lock"),
    storeOf(data, other).lock,
    join(gitDir, "index.lock"),
    join(gitDir, "packed-refs.lock"),
    // Beside the lock, under names of its kind: what is there is somebody's.
    `${lock}.leftover`,
    `${lock}.kept`,
    join(dir, "index.lock"),
    join(dir, "leftover-kept", "index.lock"),
  ];
  for (const file of [...others, lock]) {
    writeFileSync(file, `left by ${file}`);
    dated(file, 24 * HOUR);
  }
  writeFileSync(join(ws, "src", "a.ts"), "two\n");
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  await whole(snapshots, ws);
  assert.equal(existsSync(lock), false, "the store's own leftover is gone");
  for (const file of others) assert.equal(readFileSync(file, "utf8"), `left by ${file}`, `${file} is as it was`);
  // The other workspace's lock goes when that workspace is looked at, and only then.
  await assert.rejects(whole(snapshots, other), lockedAs("recent"));
  await whole(snapshots, other);
  assert.equal(existsSync(storeOf(data, other).lock), false);
});

test("a lock that another command wrote in the leftover's place right before the deletion is neither deleted nor disturbed", { skip: !windows }, async () => {
  const { ws, snapshots, lock, dir } = fresh("swapped");
  await whole(snapshots, ws);
  const real = inside(snapshots).removeLock;
  const said: string[] = [];
  let before = () => {};
  inside(snapshots).removeLock = async (path, id) => {
    before();
    const answer = await real(path, id);
    said.push(answer);
    return answer;
  };
  // The leftover passed every check. Then, before it is deleted, it is gone and another command's lock is there.
  writeFileSync(lock, "the leftover");
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  before = () => {
    rmSync(lock);
    writeFileSync(lock, "another command's lock");
  };
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  assert.deepEqual(said, ["changed"], "the deletion saw that it isn't the file that was watched");
  assert.equal(readFileSync(lock, "utf8"), "another command's lock");
  // The same file, written since the last look at it (same place, other size and time).
  before = () => {};
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  before = () => writeFileSync(lock, "another command's lock, written further");
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  assert.deepEqual(said, ["changed", "changed"]);
  assert.equal(readFileSync(lock, "utf8"), "another command's lock, written further");
  // Its writer took it away at that moment: there is nothing to delete, and the snapshot is taken.
  before = () => {};
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  before = () => rmSync(lock);
  await whole(snapshots, ws);
  assert.deepEqual(said, ["changed", "changed", "gone"]);
  // And left alone until then, it is deleted as the leftover it is.
  before = () => {};
  writeFileSync(lock, "a leftover again");
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  await whole(snapshots, ws);
  assert.deepEqual(said, ["changed", "changed", "gone", "removed"]);
  assert.deepEqual(traces(dir), []);
});

test("where it can't be told whether a lock is in use, it stays: no list of the programs that run, no answer to the deletion, or a folder by that name", async () => {
  const { ws, snapshots, lock, running } = fresh("unconfirmed");
  await whole(snapshots, ws);
  writeFileSync(lock, "");
  // A system on which nothing can be told (any but Windows): no lock is removed there, however long it was seen.
  inside(snapshots).gitPrograms = null;
  for (let i = 0; i < 3; i++) await assert.rejects(whole(snapshots, ws), lockedAs("unconfirmed"));
  assert.equal(existsSync(lock), true);
  if (windows) {
    // The programs couldn't be listed when it was first seen: nothing says who may have written it, so it isn't
    // watched yet. Once they can be, the time begins.
    let listed: Set<number> | null = null;
    inside(snapshots).gitPrograms = async () => listed;
    for (let i = 0; i < 2; i++) await assert.rejects(whole(snapshots, ws), lockedAs("unconfirmed"));
    listed = running;
    await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
    // Or they can't be listed when it would be taken off.
    listed = null;
    for (let i = 0; i < 2; i++) await assert.rejects(whole(snapshots, ws), lockedAs("unconfirmed"));
    listed = running;
    // Or the deletion gave no answer that can be read.
    const real = inside(snapshots).removeLock;
    inside(snapshots).removeLock = async () => "unknown";
    for (let i = 0; i < 2; i++) await assert.rejects(whole(snapshots, ws), lockedAs("unconfirmed"));
    assert.equal(readFileSync(lock, "utf8"), "");
    inside(snapshots).removeLock = real;
  }
  // Not a file: git writes none such, so it is nobody's to remove.
  rmSync(lock);
  mkdirSync(lock);
  writeFileSync(join(lock, "kept.txt"), "kept");
  for (let i = 0; i < 3; i++) await assert.rejects(whole(snapshots, ws), lockedAs("unconfirmed"));
  assert.equal(readFileSync(join(lock, "kept.txt"), "utf8"), "kept");
});

test("the list of the git programs that run counts only when all of it can be read and this process is in it", () => {
  const rows = [
    '"System Idle Process","0","Services","0","8 K"',
    '"node.exe","4321","Console","1","80,000 K"',
    '"git.exe","700","Console","1","9,000 K"',
    '"GIT.EXE","701","Console","1","9,000 K"',
    '"git-remote-https.exe","702","Console","1","9,000 K"',
  ];
  assert.deepEqual([...(gitProgramsIn(rows.join("\r\n") + "\r\n", 4321) ?? [])], [700, 701]);
  assert.deepEqual(gitProgramsIn(rows.slice(0, 2).join("\n"), 4321), new Set(), "none runs: an empty list, and a list all the same");
  // No answer, a sentence in place of rows, a list this process isn't in, a row cut short: no list.
  assert.equal(gitProgramsIn("", 4321), null);
  assert.equal(gitProgramsIn("INFO: No tasks are running which match the specified criteria.\r\n", 4321), null);
  assert.equal(gitProgramsIn(rows.join("\r\n"), 5), null);
  assert.equal(gitProgramsIn(`${rows.join("\r\n")}\r\n"git.exe","70`, 4321), null);
  // A row is all of its five fields, and nothing after them.
  assert.equal(gitProgramsIn('"node.exe","4321",', 4321), null);
  assert.equal(gitProgramsIn('"node.exe","4321","Console","1","80,000 K" and more', 4321), null);
  assert.equal(gitProgramsIn(`ERROR: something\r\n${rows.join("\r\n")}`, 4321), null);
});

test("a locked store is told to the owner in words: which it is, with the folder, and that Team tries again", () => {
  const at = "C:\\work\\project";
  const said = (["held", "running", "recent", "unconfirmed"] as const).map((lock) => {
    const error = firstLine(new SnapshotLocked(lock, STALE_LOCK_MS));
    const blocker = { code: "snapshot-failed", folder: at, error } as const;
    const page = folderBlockAs(blocker);
    return [`${blockerSaid(blocker)} ${blockerRecovery(blocker)}`, `${page.found} ${page.recovery}`];
  });
  for (const text of said.flat())
    assert.ok(text.includes(at) && /snapshot store is locked/.test(text) && /tries again/.test(text) && !/undefined|NaN|\[object/.test(text), text);
  assert.equal(new Set(said.flat()).size, 8, "no two read alike");
  assert.match(said[2][0], /less than 60 s ago/);
});

test("a task whose session's folder has a locked store waits and says so, and is offered by itself at a later pass once the lock is a leftover", {
  skip: !windows,
}, async (t) => {
  const s = await setup(folder(t, "ac-team-store-lock-"));
  const { workClaims, teamRuns, teamBaselines } = s.parts;
  const snapshots = (teamBaselines as unknown as { deps: { snapshots: WorkspaceSnapshots } }).deps.snapshots;
  const store = snapshots as unknown as { store(cwd: string): { env: { GIT_INDEX_FILE: string } } };
  inside(snapshots).gitPrograms = async () => new Set();
  const { task } = s.view();
  await s.call(WORKER, "release_task", { offer: s.view().offer!.id });
  await s.baseline();
  // Git was ended in the middle of a snapshot of the folder the other session works in.
  const lock = `${store.store(s.project).env.GIT_INDEX_FILE}.lock`;
  writeFileSync(lock, "");
  await workClaims.readWaiting([OTHER]);
  teamRuns.setAgent(task, OTHER);
  await s.settled();
  const blocked = s.view();
  assert.deepEqual([blocked.offer, blocked.waits, blocked.folder?.code], [null, "folder-unread", "snapshot-failed"]);
  assert.match(
    blocked.folder?.code === "snapshot-failed" ? blocked.folder.error : "",
    /^its snapshot store is locked, and the lock was found less than 60 s ago/,
  );
  // Team's own passes try again. While the lock hasn't been seen for long enough, it stays and the task waits.
  workClaims.sweep();
  await s.settled();
  assert.deepEqual([s.view().offer, s.view().folder?.code, existsSync(lock)], [null, "snapshot-failed", true]);
  // At the pass after that time the lock is taken off and the task is offered, with nothing for the owner to do.
  inside(snapshots).staleLockMs = 0;
  workClaims.sweep();
  await s.settled();
  assert.deepEqual([s.view().offer?.state, s.view().offer?.to, s.view().folder, existsSync(lock)], ["pending", OTHER, null, false]);
  await s.stop();
});
