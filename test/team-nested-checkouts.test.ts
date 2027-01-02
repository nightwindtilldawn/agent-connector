// Team: a folder that holds other checkouts (src/team-baselines.ts, src/workspace-snapshots.ts). A project's main
// checkout can hold hundreds of linked worktrees, each a checkout of its own with its own sessions. A look at the
// folder around them passes them by, by what git says they are and not by what their folder is called, so it stays
// inside what a look may read. What is the folder's own is still looked at: its tracked files, what is deleted, the
// files that always need the owner, and a submodule's files. And where a look can't be made, it says which of the
// reasons it is, with the folder, for the owner to act on.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { checkoutRoot } from "../src/messaging/git-project.ts";
import {
  blockerRecovery,
  blockerSaid,
  firstLine,
  type LookBlocker,
  SCAN_LIMITS,
  submoduleRoots,
  type ScanReads,
  scanWatched,
  TeamBaselines,
  trackedFiles,
} from "../src/team-baselines.ts";
import { TeamWork } from "../src/team-work.ts";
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
  const all = await scanWatched(root, { entries: 10_000_000, ms: 60_000 }, "", tracked, { reads: blind });
  assert.ok("found" in all && all.entries > 200_000 && checkouts.length > 300, `${"found" in all && all.entries} entries`);
  // As it was: every checkout inside was read as the folder's own, and the look gave up.
  const stopped = await scanWatched(root, SCAN_LIMITS, "", tracked, { reads: blind });
  assert.deepEqual(["code" in stopped && stopped.code, "limit" in stopped && stopped.limit], ["too-many-entries", 100_000]);

  reads.listed = 0;
  const began = performance.now();
  const scan = await scanWatched(root, SCAN_LIMITS, "", tracked, { reads });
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
    const own = await scanWatched(join(root, checkout), SCAN_LIMITS, "", ["package.json"], { reads });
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
  const much = await scanWatched(root, { entries: 14_000, ms: 10_000 }, "", tracked, { reads });
  assert.ok("code" in much && much.code === "too-many-entries", JSON.stringify(much));
  assert.deepEqual([much.limit, much.most?.path, (much.most?.entries ?? 0) > 13_000, much.nested <= 320], [14_000, "reports", true, true]);
  // And as it was found: with every checkout inside read as the folder's own, most of it is theirs.
  const most = await scanWatched(root, { entries: 150_000, ms: 10_000 }, "", tracked, { reads: blind });
  assert.deepEqual(["code" in most && most.code === "too-many-entries" && most.most?.path, "nested" in most && most.nested], [".worktrees", 0]);
  assert.deepEqual(await scanWatched(root, { entries: 3, ms: 10_000 }, "", tracked, { reads }), { code: "too-many-entries", limit: 3, nested: 0, most: null });
  const slow = await scanWatched(root, { entries: 100_000, ms: -1 }, "", tracked, { reads });
  assert.deepEqual(["code" in slow && slow.code, "step" in slow && slow.step], ["too-slow", "files"]);
  const denied: ScanReads = {
    ...reads,
    list: async (path) => {
      if (path.endsWith("secrets")) throw Object.assign(new Error("EPERM: operation not permitted, scandir"), { code: "EPERM" });
      return reads.list(path);
    },
  };
  assert.deepEqual(await scanWatched(root, SCAN_LIMITS, "", tracked, { reads: denied }), { code: "unreadable", path: "secrets", error: "EPERM" });
  // A folder that went while it was looked through is only gone. The one that was asked about is not.
  const going: ScanReads = { ...reads, list: async (path) => (path.endsWith("sandbox") ? reads.list(join(path, "nowhere")) : reads.list(path)) };
  assert.ok("found" in (await scanWatched(root, SCAN_LIMITS, "", tracked, { reads: going })));
  assert.deepEqual(await scanWatched(join(root, "nowhere"), SCAN_LIMITS, "", [], { reads }), { code: "unreadable", path: "", error: "ENOENT" });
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
  // Nor these, each with a .git that names something real that isn't this folder's: the folder itself with a file
  // called HEAD in it, the repository of the folder around it, and the record of another worktree.
  put(project, "forged/.git", "gitdir: .\n");
  put(project, "forged/HEAD", "ref: refs/heads/main\n");
  put(project, "borrowed/.git", "gitdir: ../.git\n");
  put(project, "other/.git", "gitdir: ../.git/worktrees/one\n");
  for (const at of ["forged", "borrowed", "other"]) put(project, `${at}/.env`);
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
  for (const not of ["fake", "half", "forged", "borrowed", "other", "docs", "elsewhere", "elsewhere/deep", ".worktrees", "nowhere"])
    assert.equal(is(not), false, not);
  assert.equal(checkoutRoot(library), true);
  // A worktree whose record git no longer has is a folder like any other.
  rmSync(join(project, ".git", "worktrees", "two"), { recursive: true, force: true });
  assert.equal(is("elsewhere/deep/two"), false);
});

test("each of git's files is read as git reads it, from its first byte: one that starts with an empty line or says more makes no checkout", (t) => {
  const { root, project } = nested(t);
  const is = (path: string) => checkoutRoot(join(project, path));
  const text = (path: string) => readFileSync(join(project, path), "utf8");
  // Git hides a worktree's .git file on Windows, and a hidden file can't be written over.
  const again = (path: string, said: string) => {
    rmSync(join(project, path), { force: true });
    put(project, path, said);
  };
  // A folder with objects, refs and a HEAD: one git takes, and four it doesn't.
  for (const [head, takes] of [
    ["ref: refs/heads/main\n", true],
    ["ref:refs/heads/main", true],
    [`${"a1".repeat(20)}\n`, true],
    ["\nref: refs/heads/main\n", false],
    [" ref: refs/heads/main\n", false],
    ["ref: heads/main\n", false],
    ["\ufeffref: refs/heads/main\n", false],
    ["refs/heads/main\n", false],
  ] as const) {
    rmSync(join(project, "made"), { recursive: true, force: true });
    for (const dir of ["made/.git/objects", "made/.git/refs"]) mkdirSync(join(project, dir), { recursive: true });
    put(project, "made/.git/HEAD", head);
    assert.equal(is("made"), takes, JSON.stringify(head));
  }
  // A linked worktree's .git: as git wrote it, and with a line before it, a space before it, or a line after it.
  const [file, wrote] = [".worktrees/one/.git", text(".worktrees/one/.git")];
  assert.match(wrote, /^gitdir: .+\n$/);
  for (const [said, takes] of [
    [wrote, true],
    [wrote.trimEnd(), true],
    [`\n${wrote}`, false],
    [` ${wrote}`, false],
    [`${wrote}gitdir: elsewhere\n`, false],
    [wrote.replace("gitdir: ", "gitdir:"), false],
  ] as const) {
    again(file, said);
    assert.equal(is(".worktrees/one"), takes, JSON.stringify(said));
  }
  again(file, wrote);
  // The record's own HEAD is read the same way.
  const head = ".git/worktrees/one/HEAD";
  const was = text(head);
  put(project, head, `\n${was}`);
  assert.equal(is(".worktrees/one"), false);
  put(project, head, was);
  assert.equal(is(".worktrees/one"), true);
  // A repository kept elsewhere, as git init --separate-git-dir makes one: git writes no work tree into it, so nothing
  // in a Git folder names this folder, and it is read as a part of the folder around it. Once its config names the
  // folder it is a checkout: the last core.worktree counts, in a section that is [core] and no other.
  const [apart, store] = [join(project, "apart"), join(root, "apart.git")];
  mkdirSync(apart);
  git(apart, "init", "-q", "-b", "main", `--separate-git-dir=${store}`);
  const config = readFileSync(join(store, "config"), "utf8");
  assert.doesNotMatch(config, /worktree/);
  assert.equal(is("apart"), false);
  const own = `\tworktree = ${apart.replaceAll("\\", "/")}`;
  for (const [said, takes] of [
    [`${config}[core]\n${own}\n`, true],
    [`${config}[core "other"]\n${own}\n`, false],
    [`${config}[other]\n${own}\n`, false],
    [`${config}[core]\n${own}\n[core]\n\tworktree = ../nowhere\n`, false],
    [`${config}[other]\n\tworktree = ../nowhere\n[core]\n${own}\n`, true],
  ] as const) {
    writeFileSync(join(store, "config"), said);
    assert.equal(is("apart"), takes, JSON.stringify(said.slice(-90)));
  }
  // Either way its secrets are the folder's: the look through the folder reads them while it is no checkout.
  writeFileSync(join(store, "config"), config);
  put(project, "apart/.env", "A=1\n");
  return scanWatched(project, SCAN_LIMITS, "", []).then((scan) => assert.ok("found" in scan && scan.found.has("apart/.env")));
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
    [".env", "borrowed/.env", "fake/.env", "forged/.env", "half/.env", "mod/.env", "other/.env"],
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
  // The folder that names the first worktree's record as its own: git, asked to add it, takes it for that worktree,
  // and would follow its commits. The look through the folder reads it as the plain folder it is (the test above).
  rmSync(join(project, "other"), { recursive: true });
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

test("a submodule is the folder's own whatever is in it: one whose commit holds no file is looked through too", async (t) => {
  const root = folder(t, "ac-team-empty-submodule-");
  const [project, bare] = [join(root, "project"), join(root, "bare")];
  for (const dir of [project, bare]) {
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
  }
  git(bare, "commit", "-q", "--allow-empty", "-m", "nothing in it");
  put(project, "a.txt");
  git(project, "add", "-A");
  git(project, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", bare, "mod");
  git(project, "commit", "-qm", "project");
  put(project, "mod/.env", "A=1\n");
  const [tracked, submodules] = [await trackedFiles(project, project), await submoduleRoots(project, project)];
  // Git lists no file under it, so its files say nothing of it. Its own record does.
  assert.deepEqual([tracked.filter((path) => path.startsWith("mod")), submodules, checkoutRoot(join(project, "mod"))], [[], ["mod"], true]);
  const unsaid = await scanWatched(project, SCAN_LIMITS, "", tracked);
  assert.ok("found" in unsaid && !unsaid.found.has("mod/.env") && unsaid.nested.includes("mod"), "by its files alone it would be passed by");
  const scan = await scanWatched(project, SCAN_LIMITS, "", tracked, { submodules });
  assert.ok("found" in scan);
  assert.deepEqual([scan.found.has("mod/.env"), scan.nested], [true, []]);
  // And a change of that secret is one between two looks.
  const before = scan.found.get("mod/.env");
  put(project, "mod/.env", "A=changed\n");
  const after = await scanWatched(project, SCAN_LIMITS, "", tracked, { submodules });
  assert.ok("found" in after && after.found.get("mod/.env") !== before);
  // From a folder inside the checkout, a submodule is named from there.
  put(project, "pkg/x.txt");
  git(project, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", bare, "pkg/inner");
  assert.deepEqual([await submoduleRoots(join(project, "pkg"), project), (await submoduleRoots(project, project)).sort()], [["inner"], ["mod", "pkg/inner"]]);
});

test("a submodule inside a submodule is the folder's own too, also one whose commit holds no file", async (t) => {
  const root = folder(t, "ac-team-submodule-in-submodule-");
  const [project, middle, empty] = [join(root, "project"), join(root, "middle"), join(root, "empty")];
  const file = ["-c", "protocol.file.allow=always"];
  for (const dir of [project, middle, empty]) {
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
  }
  git(empty, "commit", "-q", "--allow-empty", "-m", "nothing in it");
  put(middle, "lib.txt");
  git(middle, "add", "-A");
  git(middle, ...file, "submodule", "--quiet", "add", empty, "inner");
  git(middle, "commit", "-qm", "middle");
  put(project, "a.txt");
  git(project, "add", "-A");
  git(project, ...file, "submodule", "--quiet", "add", middle, "mod");
  git(project, ...file, "submodule", "--quiet", "update", "--init", "--recursive");
  git(project, "commit", "-qm", "project");
  assert.deepEqual([checkoutRoot(join(project, "mod")), checkoutRoot(join(project, "mod/inner"))], [true, true]);
  put(project, "mod/inner/.env", "A=1\n");
  const tracked = await trackedFiles(project, project);
  // The project's index names only the outer one, and git lists no file under the inner one.
  assert.deepEqual(
    tracked.filter((path) => path.startsWith("mod/")),
    ["mod/.gitmodules", "mod/lib.txt"],
  );
  const submodules = await submoduleRoots(project, project);
  assert.deepEqual(submodules, ["mod", "mod/inner"]);
  const scan = await scanWatched(project, SCAN_LIMITS, "", tracked, { submodules });
  assert.ok("found" in scan);
  assert.deepEqual([scan.found.has("mod/inner/.env"), scan.nested], [true, []]);
  // With the outer one alone, as the project's index gives it, the inner one would be passed by.
  const outer = await scanWatched(project, SCAN_LIMITS, "", tracked, { submodules: ["mod"] });
  assert.ok("found" in outer && !outer.found.has("mod/inner/.env") && outer.nested.includes("mod/inner"));
  // From inside the outer one, the inner one is named from there.
  assert.deepEqual(await submoduleRoots(join(project, "mod"), project), ["inner"]);
  // Where they can't all be read in time, the look fails, and says git was too slow.
  await assert.rejects(submoduleRoots(project, project, 0));
  // Git says what the outer one holds, however its repository is set up. Two ways git takes and this code's own
  // reading of a checkout doesn't: a comment after its work tree, and the work tree in the worktree's own config.
  const mod = join(project, "mod");
  const config = join(project, ".git/modules/mod/config");
  const was = readFileSync(config, "utf8");
  const still = async (how: string) => {
    assert.equal(git(mod, "rev-parse", "--show-toplevel").toString().trim().toLowerCase(), mod.replaceAll("\\", "/").toLowerCase(), how);
    assert.equal(checkoutRoot(mod), false, how);
    const roots = await submoduleRoots(project, project);
    const through = await scanWatched(project, SCAN_LIMITS, "", await trackedFiles(project, project), { submodules: roots });
    assert.ok("found" in through, how);
    assert.deepEqual([roots, through.found.has("mod/inner/.env"), through.nested], [["mod", "mod/inner"], true, []], how);
  };
  writeFileSync(config, was.replace(/^(\s*worktree = .*)$/m, "$1 # where it is checked out"));
  assert.notEqual(readFileSync(config, "utf8"), was);
  await still("a comment after core.worktree");
  writeFileSync(config, was);
  const tree = git(mod, "config", "core.worktree").toString().trim();
  git(mod, "config", "extensions.worktreeConfig", "true");
  git(mod, "config", "--worktree", "core.worktree", tree);
  git(mod, "config", "--local", "--unset", "core.worktree");
  assert.doesNotMatch(readFileSync(config, "utf8"), /worktree = /);
  await still("core.worktree in config.worktree");
});

test("the worktrees of a submodule's own repository are left out of the submodule's snapshot", async (t) => {
  const { root, project } = nested(t);
  const mod = join(project, "mod");
  git(mod, "worktree", "add", "-q", "side", "-b", "side");
  // Git names that repository's main worktree by its folder under the project's .git, which has no .git in it.
  assert.match(git(mod, "worktree", "list", "--porcelain").toString().split("\n")[0], /\.git\/modules\/mod$/);
  assert.deepEqual(await nestedWorktrees(mod), ["side"]);
  const snapshots = new WorkspaceSnapshots(join(root, "data"));
  const held = async () => (await snapshots.paths(mod, await snapshots.snapshot(mod, { whole: true }))).sort();
  assert.deepEqual(await held(), ["lib.txt"]);
});

test("a snapshot that is only tried notes nothing of a workspace with too many files, and one that measures does", async (t) => {
  const root = folder(t, "ac-team-trial-snapshot-");
  const project = join(root, "project");
  mkdirSync(project);
  for (const name of ["a.txt", "b.txt", "c.txt"]) put(project, name);
  const snapshots = new WorkspaceSnapshots(join(root, "data"));
  (snapshots as unknown as { maxFiles: number }).maxFiles = 2;
  await assert.rejects(snapshots.snapshot(project, { whole: true, trial: true }), /over 2 files/);
  assert.equal(snapshots.skipReason(project), undefined, "whoever tried decided nothing");
  // Once it holds fewer, it is measured as any workspace.
  rmSync(join(project, "c.txt"));
  assert.match(await snapshots.snapshot(project, { whole: true }), /^[0-9a-f]{40}$/);
  put(project, "c.txt");
  put(project, "d.txt");
  await assert.rejects(snapshots.snapshot(project, { whole: true }), /over 2 files/);
  assert.equal(snapshots.skipReason(project), "over 2 files");
});

test("the project's own files that stood where a worktree now is read as deleted, in the snapshot and in the look", async (t) => {
  const root = folder(t, "ac-team-worktree-over-files-");
  const project = join(root, "project");
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  put(project, "a.txt");
  put(project, "scratch/old.txt", "kept by the project\n");
  put(project, "scratch/.env", "A=1\n");
  put(project, ".gitignore", ".env\n");
  for (const args of [
    ["add", "-A"],
    ["commit", "-qm", "project"],
  ])
    git(project, ...args);
  // Not git's: a file the worktree will hold under the same name, with other words in it.
  put(project, "scratch/a.txt", "the folder's own, before\n");
  const snapshots = new WorkspaceSnapshots(join(root, "data"));
  const first = await snapshots.snapshot(project, { whole: true });
  assert.ok((await snapshots.paths(project, first)).includes("scratch/old.txt"));
  const seen = await scanWatched(project, SCAN_LIMITS, "", await trackedFiles(project, project));
  assert.ok("found" in seen && seen.found.has("scratch/.env"));
  // The folder goes, and a linked worktree is made in its place.
  rmSync(join(project, "scratch"), { recursive: true });
  git(project, "worktree", "add", "-q", "scratch", "-b", "scratch");
  assert.deepEqual(await nestedWorktrees(project), ["scratch"]);
  const second = await from(project, () => snapshots.snapshot(project, { whole: true }));
  const changed = (await snapshots.changed(project, first, second)).map((f) => `${f.status} ${f.path}`).sort();
  assert.deepEqual(changed, ["D scratch/a.txt", "D scratch/old.txt"], "the files the earlier snapshot held are gone, and the worktree is no entry");
  assert.notEqual(readFileSync(join(project, "scratch/a.txt"), "utf8"), "the folder's own, before\n", "the worktree's own file stands there");
  assert.deepEqual(
    (await snapshots.paths(project, second)).filter((path) => path.startsWith("scratch")),
    [],
  );
  // The look: the secret that was seen there is no longer among the folder's own, so two looks differ in it.
  const after = await scanWatched(
    project,
    SCAN_LIMITS,
    "",
    (await trackedFiles(project, project)).filter((path) => !path.startsWith("scratch/")),
  );
  assert.ok("found" in after && !after.found.has("scratch/.env") && after.nested.includes("scratch"));
  // While git still tracks a file of the project's there, the folder is no checkout to pass by: it is looked through.
  const tracked = await trackedFiles(project, project);
  assert.ok(tracked.includes("scratch/old.txt"), "the project's index still names it");
  const through = await scanWatched(project, SCAN_LIMITS, "", tracked);
  assert.ok("found" in through && through.nested.length === 0, "the folder is read as the project's own");
  assert.equal(through.found.has("scratch/old.txt"), false, "and the tracked file that is gone is not there, which two looks differ in");
});

test("an entry an earlier engine's snapshot took in for a worktree is taken out, once", async (t) => {
  const { root, project } = nested(t);
  // The folder that names the first worktree's record as its own: git takes it for that worktree (see above).
  rmSync(join(project, "other"), { recursive: true });
  const snapshots = new WorkspaceSnapshots(join(root, "data"));
  const store = (snapshots as unknown as { store(cwd: string): { env: Record<string, string> } }).store(project);
  // As it was taken before: everything, the worktrees inside as one entry each.
  await snapshots.snapshot(project, { whole: true });
  execFileSync("git", ["-c", "core.autocrlf=false", "add", "-A", "--ignore-errors"], {
    env: { ...process.env, ...store.env },
    windowsHide: true,
    stdio: "ignore",
  });
  const old = execFileSync("git", ["write-tree"], { env: { ...process.env, ...store.env }, windowsHide: true })
    .toString()
    .trim();
  assert.ok((await snapshots.paths(project, old)).includes(".worktrees/one"));
  // Since then one worktree was committed to, and the other has changes that aren't committed: each differs from
  // the entry the store holds for it, which git by itself refuses to take out.
  const commit = (at: string, words: string) =>
    [
      ["add", "-A"],
      ["commit", "-qm", words],
    ].map((args) => git(join(project, at), ...args));
  put(project, ".worktrees/one/later.txt");
  commit(".worktrees/one", "later");
  put(project, "elsewhere/deep/two/a.txt", "changed, not committed\n");
  put(project, "elsewhere/deep/two/new.txt");
  // From the folder itself, as an engine that was started in the project it measures: only there git finds the
  // worktrees to compare with, and refuses.
  const now = await from(project, () => snapshots.snapshot(project, { whole: true }));
  assert.deepEqual((await snapshots.changed(project, old, now)).map((f) => `${f.status} ${f.path}`).sort(), ["D .worktrees/one", "D elsewhere/deep/two"]);
  assert.equal(await snapshots.snapshot(project, { whole: true }), now, "and from then on nothing differs");
  // No file of either worktree was touched.
  assert.deepEqual([existsSync(join(project, ".worktrees/one/later.txt")), existsSync(join(project, "elsewhere/deep/two/new.txt"))], [true, true]);
  assert.equal(readFileSync(join(project, "elsewhere/deep/two/a.txt"), "utf8"), "changed, not committed\n");
  // The Workbench's snapshot, which goes on where something can't be added, takes them out the same way.
  execFileSync("git", ["-c", "core.autocrlf=false", "add", "-A", "--ignore-errors"], {
    env: { ...process.env, ...store.env },
    windowsHide: true,
    stdio: "ignore",
  });
  put(project, ".worktrees/one/again.txt");
  commit(".worktrees/one", "again");
  assert.equal(await from(project, () => snapshots.snapshot(project)), now);
});

test("a worktree git still lists, whose folder holds the project's own files again, is left out no longer", async (t) => {
  const { root, project } = nested(t);
  rmSync(join(project, "other"), { recursive: true });
  const snapshots = new WorkspaceSnapshots(join(root, "data"));
  // A snapshot from while the worktree stood there, so the store has been used: it holds nothing of that place.
  const first = await from(project, () => snapshots.snapshot(project, { whole: true }));
  assert.ok(!(await snapshots.paths(project, first)).some((path) => path.startsWith("elsewhere/")));
  // Removed by hand: git keeps its record. Then ordinary files stand there.
  rmSync(join(project, "elsewhere/deep/two"), { recursive: true });
  put(project, "elsewhere/deep/two/plain.txt", "the project's own\n");
  assert.match(git(project, "worktree", "list", "--porcelain").toString(), /elsewhere\/deep\/two[\s\S]*prunable/);
  assert.deepEqual(await nestedWorktrees(project), [".worktrees/one"]);
  const changes = async (a: string, b: string) => (await snapshots.changed(project, a, b)).map((f) => `${f.status} ${f.path}`).sort();
  const tree = await from(project, () => snapshots.snapshot(project, { whole: true }));
  assert.deepEqual(await changes(first, tree), ["A elsewhere/deep/two/plain.txt"]);
  // And from then on an edit and a new file there show, as anywhere in the folder.
  put(project, "elsewhere/deep/two/plain.txt", "edited\n");
  put(project, "elsewhere/deep/two/new.txt");
  const later = await from(project, () => snapshots.snapshot(project, { whole: true }));
  assert.deepEqual(await changes(tree, later), ["A elsewhere/deep/two/new.txt", "M elsewhere/deep/two/plain.txt"]);
  put(project, "elsewhere/deep/two/.env", "A=1\n");
  const scan = await scanWatched(project, SCAN_LIMITS, "", await trackedFiles(project, project));
  assert.ok("found" in scan && !scan.nested.includes("elsewhere/deep/two") && scan.found.has("elsewhere/deep/two/.env"));
});

test("where another checkout stands in a worktree's place, git keeps the record, and the checkout is still the folder's entry", async (t) => {
  const { root, project, library } = nested(t);
  rmSync(join(project, "other"), { recursive: true });
  const snapshots = new WorkspaceSnapshots(join(root, "data"));
  const at = "elsewhere/deep/two";
  // The worktree is removed by hand, and a clone is put where it was: a .git is there again, so git doubts nothing.
  rmSync(join(project, at), { recursive: true });
  git(project, "clone", "-q", library, at);
  assert.doesNotMatch(git(project, "worktree", "list", "--porcelain").toString(), /prunable/);
  assert.deepEqual([checkoutRoot(join(project, at)), await nestedWorktrees(project)], [true, [".worktrees/one"]]);
  // It is an entry of the folder's snapshot as any clone inside it is: a commit there shows.
  const before = await snapshots.snapshot(project, { whole: true });
  assert.ok((await snapshots.paths(project, before)).includes(at));
  put(project, `${at}/more.txt`);
  for (const args of [
    ["add", "-A"],
    ["commit", "-qm", "more"],
  ])
    git(join(project, at), ...args);
  const after = await snapshots.snapshot(project, { whole: true });
  assert.deepEqual(
    (await snapshots.changed(project, before, after)).map((f) => `${f.status} ${f.path}`),
    [`M ${at}`],
  );
  // The worktree of another repository in that place is none of this one's either.
  rmSync(join(project, at), { recursive: true });
  git(library, "worktree", "add", "-q", join(project, at), "-b", "lent");
  assert.deepEqual([checkoutRoot(join(project, at)), await nestedWorktrees(project)], [true, [".worktrees/one"]]);
});

test("a worktree is found under a name that starts with two dots, and by the system's own case", async (t) => {
  const root = folder(t, "ac-team-worktree-names-");
  const project = join(root, "project");
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  put(project, "a.txt");
  for (const args of [
    ["add", "-A"],
    ["commit", "-qm", "project"],
  ])
    git(project, ...args);
  git(project, "worktree", "add", "-q", "..archive/one", "-b", "one");
  git(project, "worktree", "add", "-q", "Trees/Two", "-b", "two");
  assert.deepEqual(await nestedWorktrees(project), ["..archive/one", "Trees/Two"]);
  const snapshots = new WorkspaceSnapshots(join(root, "data"));
  const held = async () => (await snapshots.paths(project, await snapshots.snapshot(project, { whole: true }))).sort();
  assert.deepEqual(await held(), ["a.txt"]);
  // Where the system finds a folder by any case, git's record and the disk can differ in it: still the same worktree.
  if (process.platform !== "win32") return;
  renameSync(join(project, "Trees"), join(project, "trees-moving"));
  renameSync(join(project, "trees-moving"), join(project, "trees"));
  assert.ok(checkoutRoot(join(project, "trees", "Two")));
  assert.deepEqual(await held(), ["a.txt"]);
});

test("the time a look through a folder may take counts for the checkouts it passes by too", async () => {
  const dir = (name: string) => ({ name, isDirectory: () => true });
  const root = join("X:", "many");
  const reads: ScanReads = {
    // Only checkouts inside it, and each takes a moment to open.
    list: async (path) => {
      await new Promise((done) => setTimeout(done, 4));
      return path === root ? Array.from({ length: 60 }, (_, i) => dir(`wt-${i}`)) : [{ name: ".git", isDirectory: () => false }];
    },
    stat: async () => ({ size: 1, mtimeMs: 1 }),
    checkout: () => true,
  };
  const slow = await scanWatched(root, { entries: 100_000, ms: 40 }, "", [], { reads });
  assert.deepEqual(["code" in slow && slow.code, "step" in slow && slow.step], ["too-slow", "files"]);
  const fine = await scanWatched(root, { entries: 100_000, ms: 10_000 }, "", [], { reads });
  assert.ok("found" in fine && fine.nested.length === 60 && fine.entries === 60);
});

/** Runs something with the process in a folder, as an engine started there is. Tests of one file run one after another. */
async function from<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const was = process.cwd();
  process.chdir(dir);
  try {
    return await run();
  } finally {
    process.chdir(was);
  }
}

// ---- two looks, where a checkout is inside ----

test("between two looks, a folder that is made a checkout hides nothing that was seen in it, and the folder's own still counts beside one", async () => {
  type Left = Record<string, string>;
  const made = TeamBaselines.prototype as unknown as {
    between(folder: string, from: unknown, to: unknown): Promise<Array<{ path: string; status: string; concern: string }>>;
  };
  const leftBehind = async () => ({ went: new Set(), committed: [] });
  const fake = { placeIn: () => "", deps: { snapshots: { changed: async () => [], paths: async () => [], leftBehind } } };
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

test("a look that ends well is no failure however long it took, and an offer that couldn't wait for one says so until one could", async (t) => {
  quickStore(t, () => {});
  const s = await setup(folder(t, "ac-team-slow-look-"));
  const { teamBaselines } = s.parts;
  const deps = (teamBaselines as unknown as { deps: { waitMs?: number } }).deps;
  await s.baseline();
  assert.deepEqual([(await teamBaselines.beforeOffer([s.project])).size, teamBaselines.blockerOf(s.project)], [1, null]);
  // An offer that can't wait at all: the look goes on by itself, and ends well.
  deps.waitMs = 0;
  assert.equal((await teamBaselines.beforeOffer([s.project])).size, 0);
  const waited = teamBaselines.blockerOf(s.project);
  assert.deepEqual([waited?.code, waited?.code === "too-slow" && waited.step, /project$/i.test(waited?.folder ?? "")], ["too-slow", "wait", true]);
  await s.settled();
  // Nothing failed: a plan's card has nothing to say of the folder. The task's card still says why no offer was made.
  assert.deepEqual([teamBaselines.failureOf(s.project), await teamBaselines.suitability(WORKER)], [null, null]);
  assert.equal(teamBaselines.blockerOf(s.project)?.code, "too-slow");
  // An offer that waits for the look to its end is made on it, and nothing more is said.
  assert.equal((await teamBaselines.beforeOffer([s.project], true)).size, 1);
  assert.equal(teamBaselines.blockerOf(s.project), null);
  await s.stop();
});

test("what a plan's card asks of a folder is tried and not kept: no look is counted, stored or compared, and the next look still finds what changed", async (t) => {
  quickStore(t, () => {});
  const s = await setup(folder(t, "ac-team-card-try-"));
  const { teamBaselines, db } = s.parts;
  type Inside = {
    deps: { limits?: { entries: number; ms: number } };
    outcomes: Map<string, unknown>;
    looks: Map<string, Array<{ left: Map<string, string> }>>;
    begun: number;
  };
  const inside = teamBaselines as unknown as Inside;
  await s.baseline();
  assert.equal((await teamBaselines.beforeOffer([s.project], true)).size, 1);
  await s.settled();
  const kept = () => ({
    looks: [...inside.looks.values()].reduce((n, of) => n + of.length, 0),
    begun: inside.begun,
    stored: db.prepare("SELECT count(*) AS n, max(at) AS at FROM team_folder_looks").get() as { n: number; at: number | null },
    strays: (db.prepare("SELECT count(*) AS n FROM team_task_strays").get() as { n: number }).n,
  });
  const before = kept();
  // A file that always needs the owner appears, and the card is read: no look was made in the last minute, so it tries.
  put(s.project, "late/.env", "A=1\n");
  inside.outcomes.clear();
  assert.equal(await teamBaselines.suitability(WORKER), null);
  assert.equal(inside.outcomes.size, 1, "it did try");
  assert.deepEqual(kept(), before, "and nothing of it is kept");
  // Several sessions of one plan that work in the same folder: one try serves them all, and it is a trial.
  const store = (teamBaselines as unknown as { deps: { snapshots: WorkspaceSnapshots } }).deps.snapshots;
  const taken: Array<{ whole?: boolean; trial?: boolean } | undefined> = [];
  const snapshot = store.snapshot.bind(store);
  store.snapshot = (cwd, options) => {
    taken.push(options);
    return snapshot(cwd, options);
  };
  inside.outcomes.clear();
  assert.deepEqual(await Promise.all([1, 2, 3, 4].map(() => teamBaselines.suitability(WORKER))), [null, null, null, null]);
  assert.deepEqual(taken, [{ whole: true, trial: true }]);
  store.snapshot = snapshot;
  assert.deepEqual(kept(), before);
  // A try that fails says why, as a look would, and still keeps nothing.
  inside.outcomes.clear();
  inside.deps.limits = { entries: 1, ms: 10_000 };
  assert.equal((await teamBaselines.suitability(WORKER))?.code, "too-many-entries");
  assert.deepEqual(kept(), before);
  inside.deps.limits = undefined;
  // The next look is the first that holds the file: it is compared with the last look before the card was read.
  const holding = () => [...inside.looks.values()].flatMap((of) => of.map((look) => look.left.has("late/.env")));
  assert.ok(!holding().includes(true), "no look so far holds it");
  assert.equal((await teamBaselines.beforeOffer([s.project], true)).size, 1);
  assert.deepEqual([holding().slice(0, before.looks).includes(true), holding().at(-1)], [false, true]);
  assert.ok(kept().begun > before.begun);
  await s.stop();
});

test("of several folders of a session, the owner is shown the one that waiting changes least", () => {
  const made = TeamWork.prototype as unknown as { folderBlock(session: string | null): LookBlocker | null };
  const shown = (blockers: Record<string, LookBlocker | null | undefined>, session: string | null = "s") =>
    made.folderBlock.call({ host: { folderBlocker: (at: string) => blockers[at] }, whereabouts: () => Object.keys(blockers) } as never, session);
  const wait: LookBlocker = { code: "too-slow", step: "wait", ms: 5_000, folder: "a" };
  const slow: LookBlocker = { code: "too-slow", step: "snapshot", ms: 30_000, folder: "b" };
  const full: LookBlocker = { code: "too-many-entries", limit: 100_000, nested: 0, most: null, folder: "c" };
  // A folder an offer only waited too long for doesn't stand before one that holds too much: that one is listed at once.
  assert.deepEqual([shown({ a: wait, b: slow, c: full }), shown({ a: wait, b: slow }), shown({ a: wait, c: null })], [full, slow, wait]);
  assert.deepEqual([shown({ a: null, b: undefined }), shown({}), shown({ c: full }, null)], [null, null, null]);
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
  assert.match(page[4].found, /^The last offer waited 12 s for a look at C:\\work\\project, and the look wasn't over\. Nothing failed\.$/);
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
