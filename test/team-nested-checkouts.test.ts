// Team: a folder that holds other checkouts (src/team-baselines.ts, src/workspace-snapshots.ts). A project's main
// checkout can hold hundreds of linked worktrees, each a checkout of its own with its own sessions. A look at the
// folder around them passes them by, by what git says they are and not by what their folder is called, so it stays
// inside what a look may read. What is the folder's own is still looked at: its tracked files, what is deleted, the
// files that always need the owner, and a submodule's files. And where a look can't be made, it says which of the
// reasons it is, with the folder, for the owner to act on.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { checkoutRoot } from "../src/messaging/git-project.ts";
import {
  blockerRecovery,
  blockerSaid,
  firstLine,
  type LookBlocker,
  SCAN_LIMITS,
  type ScanReads,
  scanWatched,
  TeamBaselines,
  trackedFiles,
} from "../src/team-baselines.ts";
import { nestedWorktrees, WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { folderBlockAs } from "../web/src/team-view.ts";
import { folder, git, OTHER, quickStore, setup, WORKER } from "./team-baselines-setup.ts";

const put = (root: string, path: string, text = "x") => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};

// ---- the size the fault was found at, without making it on a disk ----

/**
 * A main checkout as the one the fault was found in: 320 checkouts of their own inside it, most under `.worktrees` and
 * some elsewhere, each with a secret and 650 files, beside 15,000 files of reports, a submodule and the project's own
 * few files. Over 200,000 files and folders in all. It is only told, never written: `reads` answers for it.
 */
function large() {
  const pad = (n: number, width = 3) => String(n).padStart(width, "0");
  const checkouts = Array.from({ length: 320 }, (_, i) => (i < 310 ? `.worktrees/wt-${pad(i)}` : `sandbox/trees/co-${pad(i)}`));
  const dir = (name: string) => ({ name, isDirectory: () => true });
  const file = (name: string) => ({ name, isDirectory: () => false });
  const many = (n: number, name: (i: number) => string, as: typeof dir) => Array.from({ length: n }, (_, i) => as(name(i)));
  const root = join("X:", "project");
  const within = (path: string) => relative(root, path).replaceAll("\\", "/");
  const reads: ScanReads & { listed: number } = {
    listed: 0,
    async list(path) {
      reads.listed++;
      const at = within(path);
      if (at === "")
        return [
          dir(".git"),
          dir(".worktrees"),
          dir("reports"),
          dir("sandbox"),
          dir("secrets"),
          dir("src"),
          dir("vendor-mod"),
          file(".env"),
          file("package.json"),
        ];
      if (at === ".worktrees") return many(310, (i) => `wt-${pad(i)}`, dir);
      if (at === "sandbox") return [dir("trees")];
      if (at === "sandbox/trees") return many(10, (i) => `co-${pad(310 + i)}`, dir);
      if (at === "reports") return many(30, (i) => `run-${pad(i, 2)}`, dir);
      if (/^reports\/run-\d\d$/.test(at)) return many(500, (i) => `shot-${pad(i)}.png`, file);
      if (at === "secrets") return [file("server.key")];
      if (at === "src") return many(40, (i) => `f-${pad(i, 2)}.ts`, file);
      if (at === "vendor-mod") return [file(".git"), file(".env"), file("lib.ts")];
      const own = checkouts.find((c) => at === c || at.startsWith(`${c}/`));
      const inside = own === undefined ? null : at.slice(own.length + 1);
      if (inside === "") return [file(".git"), file(".env"), file("package.json"), dir("src")];
      if (inside === "src") return many(12, (i) => `d-${pad(i, 2)}`, dir);
      if (inside !== null && /^src\/d-\d\d$/.test(inside)) return many(54, (i) => `f-${pad(i, 2)}.ts`, file);
      throw Object.assign(new Error(`ENOENT: ${at}`), { code: "ENOENT" });
    },
    stat: async () => ({ size: 1, mtimeMs: 1 }),
    checkout: (path) => checkouts.includes(within(path)) || within(path) === "vendor-mod",
  };
  // What git tracks for the checkout around them all, the submodule's files among them, and one that is gone.
  const tracked = ["package.json", "src/f-00.ts", "src/gone.ts", "vendor-mod/.env", "vendor-mod/lib.ts"];
  return { root, reads, checkouts, tracked };
}

test("a folder with 320 checkouts of their own and over 200,000 files in it is looked through, inside the limit that stopped it", async () => {
  const { root, reads, checkouts, tracked } = large();
  // How much there is, read with no limit and no word from git on what is a checkout.
  const blind: ScanReads = { ...reads, checkout: () => false };
  const all = await scanWatched(root, { entries: 10_000_000, ms: 60_000 }, "", tracked, blind);
  assert.ok("found" in all && all.entries > 200_000 && checkouts.length > 300, `${"found" in all && all.entries} entries`);
  // As it was: every checkout inside was read as the folder's own, and the look gave up.
  const stopped = await scanWatched(root, SCAN_LIMITS, "", tracked, blind);
  assert.deepEqual(["code" in stopped && stopped.code, "limit" in stopped && stopped.limit], ["too-many-entries", 100_000]);

  reads.listed = 0;
  const began = performance.now();
  const scan = await scanWatched(root, SCAN_LIMITS, "", tracked, reads);
  assert.ok("found" in scan, JSON.stringify(scan));
  // Each checkout inside was opened once, to see its .git, and nothing below it: 15,404 entries are the folder's own,
  // in the 8 folders it has beside its reports' 30.
  assert.deepEqual([scan.entries, scan.nested.length, reads.listed], [15_404, 320, 8 + 30 + 320]);
  assert.ok(scan.entries < SCAN_LIMITS.entries / 5 && performance.now() - began < SCAN_LIMITS.ms / 5);
  assert.deepEqual([...scan.nested].sort(), [...checkouts].sort(), "by what git says of them, under whatever name");
  // The folder's own is all there: its secrets, what git tracks (also in the submodule), and not the file that is gone.
  assert.deepEqual([...scan.found].sort(), [
    [".env", "1:1"],
    ["package.json", "1:1"],
    ["secrets/server.key", "1:1"],
    ["src/f-00.ts", "there"],
    ["vendor-mod/.env", "1:1"],
    ["vendor-mod/lib.ts", "there"],
  ]);

  // Each checkout inside is looked through as itself, with what is its own.
  for (const checkout of checkouts) {
    const own = await scanWatched(join(root, checkout), SCAN_LIMITS, "", ["package.json"], reads);
    assert.ok("found" in own, checkout);
    assert.deepEqual(
      [[...own.found].sort(), own.entries, own.nested],
      [
        [
          [".env", "1:1"],
          ["package.json", "1:1"],
        ].sort(),
        4 + 12 + 12 * 54,
        [],
      ],
      checkout,
    );
  }
});

test("a look that can't go through a folder says which of three stopped it: too much, too slow, or a folder it can't read", async () => {
  const { root, reads, tracked } = large();
  const blind: ScanReads = { ...reads, checkout: () => false };
  // Too much, also once what is a checkout is passed by: the reports alone are. It says where most of it is.
  const much = await scanWatched(root, { entries: 14_000, ms: 10_000 }, "", tracked, reads);
  assert.ok("code" in much && much.code === "too-many-entries", JSON.stringify(much));
  assert.deepEqual([much.limit, much.most?.path, (much.most?.entries ?? 0) > 13_000, much.nested <= 320], [14_000, "reports", true, true]);
  // And as it was found: with every checkout inside read as the folder's own, most of it is theirs.
  const most = await scanWatched(root, { entries: 150_000, ms: 10_000 }, "", tracked, blind);
  assert.deepEqual(["code" in most && most.code === "too-many-entries" && most.most?.path, "nested" in most && most.nested], [".worktrees", 0]);
  assert.deepEqual(await scanWatched(root, { entries: 3, ms: 10_000 }, "", tracked, reads), { code: "too-many-entries", limit: 3, nested: 0, most: null });
  const slow = await scanWatched(root, { entries: 100_000, ms: -1 }, "", tracked, reads);
  assert.deepEqual(["code" in slow && slow.code, "step" in slow && slow.step], ["too-slow", "files"]);
  const denied: ScanReads = {
    ...reads,
    list: async (path) => {
      if (path.endsWith("secrets")) throw Object.assign(new Error("EPERM: operation not permitted, scandir"), { code: "EPERM" });
      return reads.list(path);
    },
  };
  assert.deepEqual(await scanWatched(root, SCAN_LIMITS, "", tracked, denied), { code: "unreadable", path: "secrets", error: "EPERM" });
  // A folder that went while it was looked through is only gone. The one that was asked about is not.
  const going: ScanReads = { ...reads, list: async (path) => (path.endsWith("sandbox") ? reads.list(join(path, "nowhere")) : reads.list(path)) };
  assert.ok("found" in (await scanWatched(root, SCAN_LIMITS, "", tracked, going)));
  assert.deepEqual(await scanWatched(join(root, "nowhere"), SCAN_LIMITS, "", [], reads), { code: "unreadable", path: "", error: "ENOENT" });
});

// ---- on a disk, with git's own worktrees, a submodule and a clone ----

/** A repository with a submodule, two linked worktrees inside it under unlike names, a clone inside it, and two folders that only look like checkouts. */
function nested(t: Parameters<typeof folder>[0]) {
  const root = folder(t, "ac-team-nested-");
  const [project, library] = [join(root, "project"), join(root, "library")];
  for (const dir of [project, library]) {
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
  }
  put(library, "lib.txt", "library\n");
  for (const args of [
    ["add", "-A"],
    ["commit", "-qm", "library"],
  ])
    git(library, ...args);
  put(project, "a.txt", "one\n");
  put(project, "docs/b.txt", "two\n");
  put(project, "build/dist/kept.js", "built\n");
  git(project, "add", "-A");
  git(project, "add", "-f", "build/dist/kept.js");
  git(project, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library, "mod");
  git(project, "commit", "-qm", "project");
  git(project, "worktree", "add", "-q", ".worktrees/one", "-b", "one");
  git(project, "worktree", "add", "-q", "elsewhere/deep/two", "-b", "two");
  git(project, "clone", "-q", library, "copies/clone");
  // Untracked in each: a secret, and something else.
  for (const at of ["", ".worktrees/one/", "elsewhere/deep/two/", "copies/clone/", "mod/"]) put(project, `${at}.env`, `at ${at}\n`);
  put(project, ".worktrees/one/scratch/n.txt");
  // Not checkouts: a .git that names nothing, and a .git folder with nothing git needs in it.
  put(project, "fake/.git", "gitdir: ../nowhere\n");
  put(project, "fake/.env");
  put(project, "half/.git/config", "[core]\n");
  put(project, "half/.env");
  return { root, project, library };
}

test("what is a checkout of its own is what git says: a linked worktree, a submodule and a clone are, under any name, and a folder that only says so is not", (t) => {
  const { project, library } = nested(t);
  const is = (path: string) => checkoutRoot(join(project, path));
  assert.deepEqual(
    [".worktrees/one", "elsewhere/deep/two", "copies/clone", "mod", ""].map(is),
    [true, true, true, true, true],
    "worktrees, a clone, a submodule, and the repository itself",
  );
  assert.deepEqual(["fake", "half", "docs", "elsewhere", "elsewhere/deep", ".worktrees", "nowhere"].map(is), [false, false, false, false, false, false, false]);
  assert.equal(checkoutRoot(library), true);
  // A worktree whose record git no longer has is a folder like any other.
  rmSync(join(project, ".git", "worktrees", "two"), { recursive: true, force: true });
  assert.equal(is("elsewhere/deep/two"), false);
});

test("a look through a real checkout passes by the worktrees and the clone inside it, and still sees its own files, its submodule's and what only looks like a checkout", async (t) => {
  const { project } = nested(t);
  const tracked = await trackedFiles(project, project);
  assert.deepEqual(
    tracked.filter((path) => path.startsWith("mod/")),
    ["mod/lib.txt"],
    "git lists the submodule's files for the checkout around it",
  );
  const scan = await scanWatched(project, SCAN_LIMITS, "", tracked);
  assert.ok("found" in scan, JSON.stringify(scan));
  assert.deepEqual([...scan.nested].sort(), [".worktrees/one", "copies/clone", "elsewhere/deep/two"]);
  const seen = [...scan.found.keys()].sort();
  // Secrets: the folder's own, the submodule's, and those in the two folders that are no checkouts. None from a checkout inside.
  assert.deepEqual(
    seen.filter((path) => path.endsWith(".env")),
    [".env", "fake/.env", "half/.env", "mod/.env"],
  );
  // Tracked files are found wherever they are: in build output, and in the submodule.
  for (const path of ["a.txt", "docs/b.txt", "build/dist/kept.js", "mod/lib.txt"]) assert.equal(scan.found.get(path), "there", path);
  // A tracked file that is deleted is no longer there, so two looks differ in it.
  rmSync(join(project, "docs/b.txt"));
  const after = await scanWatched(project, SCAN_LIMITS, "", tracked);
  assert.ok("found" in after && !after.found.has("docs/b.txt") && after.found.has("a.txt"));
  // And each worktree is looked through as itself: its own secret and its own tracked files.
  for (const own of [".worktrees/one", "elsewhere/deep/two"]) {
    const at = join(project, own);
    const its = await scanWatched(at, SCAN_LIMITS, "", await trackedFiles(at, at));
    assert.ok("found" in its && its.found.has(".env") && its.found.get("a.txt") === "there" && its.nested.length === 0, own);
  }
});

test("a snapshot of a checkout leaves the worktrees inside it out, so a commit there changes nothing here, and each of them has snapshots of its own", async (t) => {
  const { root, project } = nested(t);
  assert.deepEqual(await nestedWorktrees(project), [".worktrees/one", "elsewhere/deep/two"]);
  assert.deepEqual(await nestedWorktrees(join(project, ".worktrees/one")), [], "none inside a worktree: the others are beside it");
  assert.deepEqual(await nestedWorktrees(join(root, "nowhere")), [], "and none where git has nothing to say");
  const snapshots = new WorkspaceSnapshots(join(root, "data"));
  const first = await snapshots.snapshot(project, { whole: true });
  const held = await snapshots.paths(project, first);
  assert.deepEqual(
    held.filter((path) => path.startsWith(".worktrees") || path.startsWith("elsewhere")),
    [],
    "no worktree inside is taken in, not as one entry either",
  );
  // The folder's own files, and one entry each for its submodule and for a repository cloned into it, as before.
  for (const path of ["a.txt", "docs/b.txt", "mod", "copies/clone"]) assert.ok(held.includes(path), `${path} in ${held.join(" ")}`);

  // Work in a worktree inside: a new file, a commit. The folder around it is as it was.
  const one = join(project, ".worktrees/one");
  const before = await snapshots.snapshot(one, { whole: true });
  put(one, "src/new.ts", "export {};\n");
  put(one, "a.txt", "one, changed in the worktree\n");
  for (const args of [
    ["add", "-A"],
    ["commit", "-qm", "in the worktree"],
  ])
    git(one, ...args);
  assert.equal(await snapshots.snapshot(project, { whole: true }), first);
  // The worktree is measured by itself: its own two changes, and nothing of the folder around it.
  const worked = await snapshots.snapshot(one, { whole: true });
  assert.deepEqual((await snapshots.changed(one, before, worked)).map((f) => `${f.status} ${f.path}`).sort(), ["A src/new.ts", "M a.txt"]);

  // What changes in the folder itself is seen as ever: a change, a deletion, and a new commit in its submodule.
  put(project, "a.txt", "one, changed here\n");
  rmSync(join(project, "docs/b.txt"));
  put(project, "mod/lib.txt", "library, changed\n");
  git(join(project, "mod"), "commit", "-qam", "in the submodule");
  const second = await snapshots.snapshot(project, { whole: true });
  assert.deepEqual((await snapshots.changed(project, first, second)).map((f) => `${f.status} ${f.path}`).sort(), ["D docs/b.txt", "M a.txt", "M mod"]);
  assert.equal(await snapshots.snapshot(one, { whole: true }), worked, "and that is nothing to the worktree");
});

// ---- two looks, where a checkout is inside ----

test("between two looks, a folder that is made a checkout hides nothing that was seen in it, and the folder's own still counts beside one", async () => {
  type Left = Record<string, string>;
  const made = TeamBaselines.prototype as unknown as {
    between(folder: string, from: unknown, to: unknown): Promise<Array<{ path: string; status: string; concern: string }>>;
  };
  const fake = { placeIn: () => "", deps: { snapshots: { changed: async () => [], paths: async () => [] } } };
  const between = async (from: Left, to: Left) =>
    (await made.between.call(fake as never, "F", { tree: "a", left: new Map(Object.entries(from)) }, { tree: "b", left: new Map(Object.entries(to)) })).map(
      (f) => `${f.status} ${f.path} ${f.concern}`,
    );
  // A look holds nothing of a checkout it passed by, so a worktree that is added, worked in or removed is no difference.
  assert.deepEqual(await between({ ".env": "1:1", "a.txt": "there" }, { ".env": "1:1", "a.txt": "there" }), []);
  // The folder's own still counts: a secret that changed, a tracked file that is gone.
  assert.deepEqual(await between({ ".env": "1:1", "a.txt": "there" }, { ".env": "2:2" }), ["M .env authorization", "D a.txt deleted"]);
  // A folder that is made a repository after its secret was seen: the secret reads as gone, which asks the owner.
  assert.deepEqual(await between({ "sub/.env": "1:1" }, {}), ["D sub/.env deleted"]);
  // And one that is a checkout no longer: its secret is the folder's own from then on.
  assert.deepEqual(await between({}, { "sub/.env": "1:1" }), ["A sub/.env authorization"]);
});

test("a folder that is made a repository between two looks: what was seen in it reads as gone, on a real disk", async (t) => {
  const root = folder(t, "ac-team-made-checkout-");
  put(root, ".env", "A=1\n");
  put(root, "sub/.env", "B=1\n");
  put(root, "sub/notes.txt");
  const before = await scanWatched(root);
  assert.ok("found" in before);
  assert.deepEqual([[...before.found.keys()].sort(), before.nested], [[".env", "sub/.env"], []]);
  // A file that only says it is a checkout changes nothing.
  put(root, "sub/.git", "gitdir: ../nowhere\n");
  const said = await scanWatched(root);
  assert.ok("found" in said);
  assert.deepEqual([[...said.found.keys()].sort(), said.nested], [[".env", "sub/.env"], []]);
  // A repository does: the look passes it by, and holds its secret no longer, so the two looks differ in it.
  rmSync(join(root, "sub/.git"));
  git(join(root, "sub"), "init", "-q");
  const after = await scanWatched(root);
  assert.ok("found" in after);
  assert.deepEqual([[...after.found.keys()].sort(), after.nested], [[".env"], ["sub"]]);
});

// ---- told to the owner ----

test("a task that waits for a look at its session's folder says what stopped the look, and one that holds too much is the owner's at once", async (t) => {
  quickStore(t, () => {});
  const s = await setup(folder(t, "ac-team-folder-blocked-"));
  const { workClaims, teamRuns, teamBaselines } = s.parts;
  const deps = (teamBaselines as unknown as { deps: { limits?: { entries: number; ms: number } } }).deps;
  const { task } = s.view();
  await s.call(WORKER, "release_task", { offer: s.view().offer!.id });
  await s.baseline();
  assert.equal(s.view().folder, null, "nothing is said of a folder while no offer waits for it");
  // The other session's folder holds more than a look may read.
  deps.limits = { entries: 3, ms: 10_000 };
  await workClaims.readWaiting([OTHER]);
  teamRuns.setAgent(task, OTHER);
  await s.settled();
  const blocked = s.view();
  assert.deepEqual([blocked.offer, blocked.waits], [null, "folder-unread"]);
  assert.deepEqual({ ...blocked.folder, folder: "" }, { code: "too-many-entries", limit: 3, nested: 0, most: null, folder: "" });
  assert.match(blocked.folder!.folder, /project$/);
  // Waiting ten minutes would say nothing new: the owner is shown it at the next pass.
  workClaims.sweep();
  await s.settled();
  assert.deepEqual([s.view().listed?.reason, s.view().folder?.code, s.view().offer], ["folder-unread", "too-many-entries", null]);
  // The same is said before anybody is named: of a session, whether a look at where it works could be made.
  const unsuitable = await teamBaselines.suitability(OTHER);
  assert.deepEqual([unsuitable?.code, unsuitable?.folder], ["too-many-entries", blocked.folder!.folder]);
  assert.equal(await teamBaselines.suitability("test:nobody"), undefined, "a session with no folder that is known: it can't be told");
  // Once the folder can be looked at, the task is offered by itself and nothing more is said of the folder.
  deps.limits = undefined;
  workClaims.sweep();
  await s.settled();
  assert.deepEqual([s.view().offer?.state, s.view().offer?.to, s.view().listed, s.view().folder], ["pending", OTHER, null, null]);
  assert.equal(await teamBaselines.suitability(OTHER), null);
  await s.stop();
});

test("each reason a folder can't be looked at has its own words for the owner: what was found, with the folder, and what to do", () => {
  const at = "C:\\work\\project";
  const blockers: LookBlocker[] = [
    { code: "too-many-entries", limit: 100_000, nested: 310, most: { path: "reports", entries: 16_109 }, folder: at },
    { code: "too-slow", step: "files", ms: 10_000, folder: at },
    { code: "too-slow", step: "snapshot", ms: 30_000, folder: at },
    { code: "too-slow", step: "git", ms: 10_000, folder: at },
    { code: "too-slow", step: "wait", ms: 11_900, folder: at },
    { code: "unreadable", path: "reports/locked", error: "EPERM", folder: at },
    { code: "snapshot-failed", error: "fatal: unable to write new index file", folder: at },
    { code: "failed", error: "fatal: .git/index: index file smaller than expected", folder: at },
    { code: "unplaced", folder: at },
  ];
  const page = blockers.map(folderBlockAs);
  const card = blockers.map((b) => `${blockerSaid(b)} ${blockerRecovery(b)}`);
  for (const said of [...page.map((p) => `${p.found} ${p.recovery}`), ...card]) assert.ok(said.includes(at) && !/undefined|NaN|\[object/.test(said), said);
  assert.equal(new Set(page.map((p) => p.found)).size, blockers.length, "no two read alike");
  assert.equal(new Set(card).size, blockers.length);
  assert.deepEqual(
    [...new Set(page.map((p) => p.label))],
    [
      "Its folder holds too much to look through",
      "Its folder takes too long to look at",
      "A folder of its session can't be read",
      "Its folder's snapshot failed",
      "The look at its folder failed",
      "Its folder isn't in a project",
    ],
  );
  assert.match(
    page[0].found,
    /more than 100,000 files and folders, not counting .* other checkouts inside it\. Of what was read, most is under reports \(16,109\)\.$/,
  );
  assert.match(page[0].recovery, /^Move what fills the folder out of it, or open a session for this task in a checkout of its own, such as a new Git worktree/);
  assert.match(page[4].found, /took 12 s, longer than an offer waits/);
  // Of a git command that failed, what git said, and not the command.
  const failed = new Error(
    "Command failed: git -c core.autocrlf=false add -A --ignore-errors\nwarning: something else\nfatal: Unable to create 'C:/data/x.index.lock': File exists.\n\nAnother git process seems to be running",
  );
  assert.deepEqual(
    [firstLine(failed), firstLine(new Error("plain")), firstLine("")],
    ["fatal: Unable to create 'C:/data/x.index.lock': File exists.", "plain", ""],
  );
  assert.match(page[5].found, /^reports\/locked in C:\\work\\project couldn't be read \(EPERM\)\.$/);
  assert.match(
    card[0],
    /holds more than 100,000 files and folders .* most of those read under reports\. Move what fills the folder out of it, or open a session for it in a checkout of its own/,
  );
});
