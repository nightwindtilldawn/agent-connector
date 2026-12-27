// A lock that git left on a snapshot store's index (src/workspace-snapshots.ts). Git writes `<index>.lock` while it
// changes the index. When git is ended in the middle, as when the engine stops or a command runs out of time, the lock
// stays and every later snapshot of that folder fails. The store takes such a leftover off by itself, and only what is
// surely one: its own index's lock, untouched for longer than a snapshot's git command may run, that no program has
// open. A lock in use, a lock of the project's own repository and every other file stay as they are.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { blockerRecovery, blockerSaid, firstLine } from "../src/team-baselines.ts";
import { SnapshotLocked, STALE_LOCK_MS, WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { folderBlockAs } from "../web/src/team-view.ts";
import { folder, setup, WORKER } from "./team-baselines-setup.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-connector-snapshot-locks-")));
const stores: WorkspaceSnapshots[] = [];
after(async () => {
  await Promise.all(stores.map((s) => s.settled()));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Windows moves no file that a program has open as git has its lock. Only there can a leftover be told from one in use. */
const windows = process.platform === "win32";
const HOUR = 60 * 60 * 1000;

/** A workspace with a store of its own, and where that store keeps its index, its lock and its git folder. */
function fresh(name: string) {
  const ws = join(root, name, "ws");
  const data = join(root, name, "data");
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "a.ts"), "one\n");
  const snapshots = new WorkspaceSnapshots(data);
  stores.push(snapshots);
  return { ws, data, snapshots, ...storeOf(data, ws) };
}
/** The files of a workspace's store, as the store names them. */
function storeOf(data: string, ws: string) {
  const id = createHash("sha1").update(resolve(ws).toLowerCase()).digest("hex").slice(0, 16);
  const index = join(data, "snapshots", `${id}.index`);
  return { index, lock: `${index}.lock`, gitDir: join(data, "snapshots", `${id}.git`) };
}
/** A file made to look as if it was last written that long ago. */
const aged = (file: string, ms: number) => {
  const at = new Date(Date.now() - ms);
  utimesSync(file, at, at);
};
const whole = (s: WorkspaceSnapshots, ws: string) => s.snapshot(ws, { whole: true });
const lockedAs = (lock: SnapshotLocked["lock"]) => (error: unknown) => error instanceof SnapshotLocked && error.lock === lock;

/** A real git command that holds the lock on a store's index until its input ends, as one in the middle of its work does. */
async function gitHolding(store: ReturnType<typeof storeOf>, ws: string) {
  const env = { ...process.env, GIT_DIR: store.gitDir, GIT_WORK_TREE: ws, GIT_INDEX_FILE: store.index };
  const child: ChildProcess = spawn("git", ["update-index", "--index-info"], { env, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  const over = new Promise<number | null>((done) => child.on("close", done));
  for (let i = 0; i < 500 && !existsSync(store.lock); i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.ok(existsSync(store.lock), "git wrote its lock");
  return {
    async end() {
      child.stdin?.end();
      return over;
    },
  };
}

test("a lock that an ended git command left on the store's index is taken off once it is old enough, and snapshots go on", { skip: !windows }, async () => {
  const { ws, snapshots, lock } = fresh("leftover");
  const first = await whole(snapshots, ws);
  assert.equal(existsSync(lock), false, "git takes its own lock away when it is done");
  // Git was ended in the middle a moment ago: its lock is there, and nothing says yet that it is a leftover.
  writeFileSync(lock, "");
  writeFileSync(join(ws, "src", "a.ts"), "two\n");
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  assert.equal(existsSync(lock), true, "a lock that young stays");
  // Short of the time a leftover must have stood, it still stays.
  aged(lock, STALE_LOCK_MS - 5_000);
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  assert.equal(existsSync(lock), true);
  // Past it, with no program holding it: a leftover. It is taken off and the snapshot is whole again.
  aged(lock, STALE_LOCK_MS + 1_000);
  const second = await whole(snapshots, ws);
  assert.notEqual(second, first, "the snapshot holds the file as it is now");
  assert.deepEqual(
    (await snapshots.changed(ws, first, second)).map((f) => [f.status, f.path]),
    [["M", "src/a.ts"]],
  );
  assert.deepEqual(
    readdirSync(join(lock, "..")).filter((name) => name.includes(".lock")),
    [],
    "nothing of the lock is left, also not what it was moved to",
  );
  // And one that measures a turn (not `whole`) is helped the same way.
  writeFileSync(lock, "");
  aged(lock, HOUR);
  writeFileSync(join(ws, "src", "a.ts"), "three\n");
  assert.notEqual(await snapshots.snapshot(ws), second);
  assert.equal(existsSync(lock), false);
});

test("a lock that a running git command holds stays, however long ago it was written", { skip: !windows }, async () => {
  const { ws, snapshots, lock, ...store } = fresh("held");
  const first = await whole(snapshots, ws);
  const git = await gitHolding({ lock, ...store }, ws);
  try {
    aged(lock, 24 * HOUR);
    writeFileSync(join(ws, "src", "a.ts"), "two\n");
    for (let i = 0; i < 3; i++) {
      await assert.rejects(whole(snapshots, ws), lockedAs("held"));
      assert.equal(existsSync(lock), true, "the lock of a command at work is never removed");
      assert.equal(existsSync(`${lock}.leftover`), false, "nor moved");
    }
    // Who measures a turn gets no word of a lock, and takes none off either: git fails or leaves the index as it was.
    await snapshots.snapshot(ws).catch(() => {});
    assert.equal(existsSync(lock), true);
  } finally {
    assert.equal(await git.end(), 0, "git ended well: it could still write its index, since its lock was left alone");
  }
  assert.equal(existsSync(lock), false, "git took its own lock away");
  assert.notEqual(await whole(snapshots, ws), first);
});

test("only the lock on the store's own index is ever taken off: no lock of the project's repository, of another store or beside it", {
  skip: !windows,
}, async () => {
  const { ws, data, snapshots, lock, gitDir } = fresh("unrelated");
  const other = join(root, "unrelated", "other");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "b.ts"), "b\n");
  // The project is a repository of its own, and git was once ended in the middle there too.
  execFileSync("git", ["init", "-q", ws], { windowsHide: true });
  await whole(snapshots, ws);
  await whole(snapshots, other);
  const others = [
    join(ws, ".git", "index.lock"),
    join(ws, ".git", "HEAD.lock"),
    join(ws, "src", "index.lock"),
    storeOf(data, other).lock,
    join(gitDir, "index.lock"),
    join(gitDir, "packed-refs.lock"),
    `${lock}.kept`,
    join(data, "snapshots", "index.lock"),
  ];
  for (const file of [...others, lock]) {
    writeFileSync(file, `left by ${file}`);
    aged(file, 24 * HOUR);
  }
  writeFileSync(join(ws, "src", "a.ts"), "two\n");
  await whole(snapshots, ws);
  assert.equal(existsSync(lock), false, "the store's own leftover is gone");
  for (const file of others) assert.equal(readFileSync(file, "utf8"), `left by ${file}`, `${file} is as it was`);
  // The other workspace's lock goes when that workspace is looked at, and only then.
  await whole(snapshots, other);
  assert.equal(existsSync(storeOf(data, other).lock), false);
});

test("where it can't be told whether a lock is in use, it stays: a system that moves open files, a folder by that name, a time yet to come", async () => {
  const { ws, snapshots, lock } = fresh("unconfirmed");
  await whole(snapshots, ws);
  // A system on which a move proves nothing: no lock is removed there, whatever its age.
  const inside = snapshots as unknown as { confirmsLocks: boolean; staleLockMs: number };
  const confirms = inside.confirmsLocks;
  assert.equal(confirms, windows);
  inside.confirmsLocks = false;
  writeFileSync(lock, "");
  aged(lock, 24 * HOUR);
  await assert.rejects(whole(snapshots, ws), lockedAs("unconfirmed"));
  assert.equal(existsSync(lock), true);
  inside.confirmsLocks = confirms;
  // Written at a time that is yet to come (a clock that was set back): no age can be told.
  const ahead = new Date(Date.now() + HOUR);
  utimesSync(lock, ahead, ahead);
  await assert.rejects(whole(snapshots, ws), lockedAs("recent"));
  assert.equal(existsSync(lock), true);
  // Not a file: git writes none such, so it is nobody's to remove.
  rmSync(lock);
  mkdirSync(lock);
  writeFileSync(join(lock, "kept.txt"), "kept");
  aged(lock, 24 * HOUR);
  await assert.rejects(whole(snapshots, ws), lockedAs("unconfirmed"));
  assert.equal(readFileSync(join(lock, "kept.txt"), "utf8"), "kept");
});

test("a locked store is told to the owner in words: which it is, with the folder, and that Team tries again", () => {
  const at = "C:\\work\\project";
  const said = (["held", "recent", "unconfirmed"] as const).map((lock) => {
    const error = firstLine(new SnapshotLocked(lock, STALE_LOCK_MS));
    const blocker = { code: "snapshot-failed", folder: at, error } as const;
    const page = folderBlockAs(blocker);
    return [`${blockerSaid(blocker)} ${blockerRecovery(blocker)}`, `${page.found} ${page.recovery}`];
  });
  for (const text of said.flat())
    assert.ok(text.includes(at) && /snapshot store/.test(text) && /tries again/.test(text) && !/undefined|NaN|\[object/.test(text), text);
  assert.equal(new Set(said.flat()).size, 6, "no two read alike");
  assert.match(said[1][0], /less than 60 s ago/);
});

test("a look at a folder whose store is locked says so, and is made again by itself once the lock is a leftover", { skip: !windows }, async (t) => {
  const s = await setup(folder(t, "ac-team-store-lock-"));
  const { teamBaselines } = s.parts;
  const inside = teamBaselines as unknown as { deps: { snapshots: WorkspaceSnapshots }; outcomes: Map<string, unknown> };
  const store = inside.deps.snapshots as unknown as { store(cwd: string): { env: { GIT_INDEX_FILE: string } } };
  await s.baseline();
  const lock = `${store.store(s.project).env.GIT_INDEX_FILE}.lock`;
  assert.equal(await teamBaselines.suitability(WORKER), null);
  writeFileSync(lock, "");
  inside.outcomes.clear();
  const blocked = await teamBaselines.suitability(WORKER);
  assert.equal(blocked?.code, "snapshot-failed");
  assert.match(blocked?.code === "snapshot-failed" ? blocked.error : "", /^its snapshot store was locked less than 60 s ago/);
  assert.equal(existsSync(lock), true);
  aged(lock, STALE_LOCK_MS + 1_000);
  inside.outcomes.clear();
  assert.equal(await teamBaselines.suitability(WORKER), null, "the look is made again, with nothing for the owner to do");
  assert.equal(existsSync(lock), false);
  await s.stop();
});
