// Projects.projectNow, the Team rules' question of which project a folder is in (docs/team.md, "The turn limit").
// Three answers: a project, none, or undefined for "can't be told". Real repositories, made with git in a temporary
// folder, whose files are then broken in every way a file can be: whatever they hold, the answer is the folder's true
// project or undefined. Never another project, and never "none" where there is a repository.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { Worker } from "node:worker_threads";
import { openDb } from "../src/db.ts";
import { Projects } from "../src/messaging/projects.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-git-project-")));
after(() => rmSync(root, { recursive: true, force: true }));
const real = { skip: process.platform !== "win32" || spawnSync("git", ["--version"]).status !== 0 };
// hideDotFiles: git hides the .git files it makes on Windows, and a hidden file can't be written again in place.
const SETTINGS = ["user.name=t", "user.email=t@example.invalid", "commit.gpgsign=false", "protocol.file.allow=always", "core.hideDotFiles=false"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", [...SETTINGS.flatMap((s) => ["-c", s]), ...args], { cwd, stdio: "pipe" });
const folder = (...parts: string[]) => {
  const p = join(root, ...parts);
  mkdirSync(p, { recursive: true });
  return p;
};

/**
 * Every layout git makes, each inside the registered folder `around`: a boundary that is passed over shows as that
 * folder's project. `project` is the id the rest of the app has for it (Projects.place, unbroken); `files` are the
 * files that say so: the .git file and, for a linked worktree, its administrative folder's commondir and gitdir.
 */
interface Layout {
  name: string;
  folder: string;
  project: string;
  files: string[];
  /** Its Git folder's config, where that names the checkout back. */
  config?: string;
}
let made: { projects: Projects; around: string; plain: Layout; layouts: Layout[]; linked: Layout; at: Record<string, string> } | null = null;
function layouts() {
  if (made) return made;
  const around = folder("around");
  const at = Object.fromEntries(["repo", "source", "super", "separate"].map((n) => [n, folder("around", n)])) as Record<string, string>;
  const tree = (n: string) => join(around, n);
  for (const n of ["repo", "source", "super"]) {
    git(at[n]!, "init", "-q");
    git(at[n]!, "commit", "-q", "--allow-empty", "-m", "first");
  }
  git(at.repo!, "worktree", "add", "-q", "-b", "one", tree("linked"));
  git(at.repo!, "worktree", "add", "-q", "-b", "two", tree("linked-2"));
  git(at.super!, "submodule", "add", "-q", at.source!, "sub");
  at.sub = join(at.super!, "sub");
  at.subGit = join(at.super!, ".git", "modules", "sub");
  git(at.sub, "worktree", "add", "-q", "-b", "sub-tree", tree("sub-linked"));
  at.bare = tree("bare.git");
  git(around, "clone", "-q", "--bare", at.source!, at.bare);
  git(at.bare, "worktree", "add", "-q", "-b", "bare-tree", tree("bare-linked"));
  at.separateGit = tree("separate-git");
  git(at.separate!, "init", "-q", `--separate-git-dir=${at.separateGit}`);
  git(at.separate!, "commit", "-q", "--allow-empty", "-m", "first");
  git(at.separate!, "worktree", "add", "-q", "-b", "separate-tree", tree("separate-linked"));
  git(at.separate!, "config", "core.worktree", at.separate!);
  const admin = (common: string, name: string) => ["commondir", "gitdir"].map((f) => join(common, "worktrees", name, f));
  const linked = (name: string, project: string, common: string): Layout => ({
    name,
    folder: tree(name),
    project,
    files: [join(tree(name), ".git"), ...admin(common, name)],
  });
  const own = (name: string, dir: string, gitFolder: string): Layout => ({
    name,
    folder: dir,
    project: dir,
    files: [join(dir, ".git")],
    config: join(gitFolder, "config"),
  });
  // Git hides these two whatever that setting says.
  for (const dir of [at.sub, at.separate!]) execFileSync("attrib", ["-h", join(dir, ".git")]);
  const repoGit = join(at.repo!, ".git");
  // Newer git writes these itself when asked to; the same files are written here for any git.
  const relative = linked("linked-2", at.repo!, repoGit);
  writeFileSync(relative.files[0]!, "gitdir: ../repo/.git/worktrees/linked-2\n");
  writeFileSync(relative.files[2]!, "../../../../linked-2/.git\n");
  const projects = new Projects(openDb(":memory:"));
  assert.ok(projects.register(around).ok);
  made = {
    projects,
    around,
    at,
    plain: { name: "repo", folder: at.repo!, project: at.repo!, files: [] },
    linked: linked("linked", at.repo!, repoGit),
    layouts: [
      linked("linked", at.repo!, repoGit),
      relative,
      linked("bare-linked", at.bare, at.bare),
      linked("separate-linked", at.separateGit, at.separateGit),
      linked("sub-linked", at.subGit, at.subGit),
      own("submodule", at.sub, at.subGit),
      own("separate", at.separate!, at.separateGit),
    ],
  };
  return made;
}

/** Runs `check` with a file holding something else, or missing, or being a folder, and puts it back. */
function holding(file: string, content: string | null | "folder", check: () => void) {
  const before = readFileSync(file);
  if (content === null || content === "folder") rmSync(file);
  if (content === "folder") mkdirSync(file);
  else if (content !== null) writeFileSync(file, content);
  try {
    check();
  } finally {
    if (content === "folder") rmSync(file, { recursive: true });
    writeFileSync(file, before);
  }
}

test("each layout git makes is in the project the rest of the app places it in", real, () => {
  const { projects, plain, layouts: all, around } = layouts();
  for (const l of [plain, ...all]) {
    const deep = join(l.folder, "src", "deep");
    mkdirSync(deep, { recursive: true });
    for (const f of [l.folder, deep, deep.toUpperCase()]) {
      assert.equal(projects.projectNow(f), l.project, `${l.name}: ${f}`);
      assert.equal(projects.place(f)?.project?.id, l.project, l.name);
    }
    // A registered folder inside is its own project, whatever the repository around it looks like.
    const inner = join(l.folder, "registered");
    mkdirSync(inner);
    assert.ok(projects.register(inner).ok);
    assert.equal(projects.projectNow(inner), inner, l.name);
    if (l.files[0]) holding(l.files[0], "", () => assert.equal(projects.projectNow(inner), inner, l.name));
    projects.unregister(inner);
  }
  assert.equal(projects.projectNow(folder("around", "ordinary")), around);
  assert.equal(projects.projectNow(folder("nowhere", "deep")), null, "no repository and no registered folder");
});

test("what the .git file, commondir and gitdir can hold: the true project or undefined, never another one or none", real, () => {
  const { projects, layouts: all, at } = layouts();
  for (const l of all) {
    const [dot, common, back] = l.files as [string, string?, string?];
    const says = (file: string, what: string, content: string | null, expected: string | undefined) =>
      holding(file, content, () => {
        const said = `${l.name}: ${file} ${what}`;
        assert.equal(projects.projectNow(l.folder), expected, said);
        if (expected !== undefined) return;
        // With one file damaged, the project it is truly in still says that it may be its own; one it was never in doesn't,
        // unless the file now names that one.
        assert.equal(projects.mayBeIn(l.folder, l.project), true, said);
        if (!what.startsWith("naming "))
          for (const other of [at.source!, at.bare!, at.separateGit!].filter((o) => o !== l.project))
            assert.equal(projects.mayBeIn(l.folder, other), false, `${said}: ${other}`);
      });
    const whole = new Map(l.files.map((f) => [f, readFileSync(f, "utf8")]));
    const target = whole.get(dot)!.slice("gitdir: ".length, -1);
    for (const [file, text] of whole) {
      says(file, "as it is", text, l.project);
      says(file, "with Windows line ends", text.replace("\n", "\r\n"), l.project);
      says(file, "empty", "", undefined);
      for (const blank of ["\n", " ", " \n", "\t\r\n", "\n\n", "\0\0\0\0", "\0\n"]) says(file, `blank ${JSON.stringify(blank)}`, blank, undefined);
      says(file, "without its last newline, which git doesn't need", text.slice(0, -1), l.project);
      says(file, "more than one line", `${text}${text}`, undefined);
      says(file, "a line before it", `x\n${text}`, undefined);
      says(file, "with a byte order mark", `\ufeff${text}`, undefined);
      says(file, "a folder", "folder", undefined);
      const prefix = file === dot ? "gitdir: " : "";
      says(file, "a path that doesn't exist", `${prefix}${join(root, "gone")}\n`, undefined);
      says(file, "itself", `${prefix}${file}\n`, undefined);
      says(file, "its own folder", `${prefix}.\n`, undefined);
      says(file, "outside any repository", `${prefix}${folder("nowhere")}\n`, undefined);
      says(file, "an ordinary folder", `${prefix}${join(at.repo!, "src")}\n`, undefined);
      // Another repository, whichever way it is named; its own, by its whole path, is right.
      const own = file === dot ? target : join(l.project, l.project === at.repo ? ".git" : "");
      for (const other of [at.source!, join(at.source!, ".git"), join(at.repo!, ".git"), at.bare!, at.subGit!, at.separateGit!]) {
        const right = file !== back && resolve(l.folder, own) === other;
        says(file, `naming ${other}`, `${prefix}${other}\n`, right ? l.project : undefined);
      }
    }
    for (const wrong of ["", "gitdir:", "gitdir=", "gitdir ", "Gitdir: ", " gitdir: ", "worktree: ", "ref: "])
      says(dot, `prefix ${JSON.stringify(wrong)}`, `${wrong}${target}\n`, undefined);
    // Missing: with no .git file at all the folder is no checkout any more. The other two make their folder unreadable.
    if (common && back) for (const file of [common, back]) says(file, "missing", null, undefined);
  }
  // Another worktree's administrative folder, of this repository and of another.
  const [one, two, bare] = all as [Layout, Layout, Layout];
  for (const other of [two, bare])
    holding(one.files[0]!, `gitdir: ${dirname(other.files[1]!)}\n`, () => assert.equal(projects.projectNow(one.folder), undefined, other.name));
});

test("cut off anywhere, with or without a newline after the cut, each file gives the true project or undefined", real, () => {
  const { projects, layouts: all } = layouts();
  for (const l of all)
    for (const file of [...l.files, ...(l.config ? [l.config] : [])]) {
      const text = readFileSync(file, "utf8");
      const wrong: string[] = [];
      holding(file, "", () => {
        // A cut inside the temporary folder's own path names folders that aren't this test's: a few are enough.
        const at = text.replaceAll("/", "\\").indexOf(root);
        const above = at < 0 ? 12 : at + dirname(root).length;
        for (let n = 0; n < text.length - 1; n += n === 12 ? above - 11 : 1)
          for (const end of ["", "\n"]) {
            writeFileSync(file, text.slice(0, n) + end);
            const answer = projects.projectNow(l.folder);
            // A config cut off after the line that matters still says it.
            if (answer !== undefined && !(file === l.config && answer === l.project)) wrong.push(`${JSON.stringify(text.slice(0, n) + end)} -> ${answer}`);
          }
      });
      assert.deepEqual(wrong, [], `${l.name}: ${file}`);
      assert.equal(projects.projectNow(l.folder), l.project);
    }
});

test("a .git that is a folder or a link, and the repository it needs", real, () => {
  const { projects, plain, linked, at } = layouts();
  const dot = linked.files[0]!;
  const text = readFileSync(dot);
  const instead = (make: () => void, expected: string | undefined, said: string) => {
    rmSync(dot);
    make();
    try {
      assert.equal(projects.projectNow(linked.folder), expected, said);
    } finally {
      rmSync(dot, { recursive: true, force: true });
      writeFileSync(dot, text);
    }
  };
  // A folder where the file was: empty, or a copy of the administrative folder.
  instead(() => mkdirSync(dot), undefined, "an empty folder");
  instead(() => cpSync(dirname(linked.files[1]!), dot, { recursive: true }), undefined, "the administrative folder itself");
  // A link: to the repository, to another folder, and to nothing.
  instead(() => symlinkSync(join(at.repo!, ".git"), dot, "junction"), undefined, "a link to a repository");
  instead(() => symlinkSync(folder("nowhere"), dot, "junction"), undefined, "a link to an ordinary folder");
  instead(() => symlinkSync(join(root, "gone"), dot, "junction"), undefined, "a link to nothing");
  // A repository really made there is the folder's own.
  instead(() => git(linked.folder, "init", "-q"), linked.folder, "a repository of its own");
  assert.equal(projects.projectNow(linked.folder), linked.project);

  // A repository missing what git itself needs of one, for the checkout and for its worktree.
  for (const part of ["HEAD", "objects", "refs"]) {
    const here = join(plain.folder, ".git", part);
    renameSync(here, `${here}-away`);
    try {
      assert.deepEqual([projects.projectNow(plain.folder), projects.projectNow(linked.folder)], [undefined, undefined], part);
    } finally {
      renameSync(`${here}-away`, here);
    }
  }
  // Inside a repository's own folders, where there is no checkout: the project around it only when it is that one's.
  assert.equal(projects.projectNow(join(plain.folder, ".git", "hooks")), plain.project);
  for (const inside of [at.bare!, join(at.bare!, "refs"), at.separateGit!, at.subGit!]) assert.equal(projects.projectNow(inside), undefined, inside);
});

test("a Git folder kept elsewhere is this checkout's only when it names it back", real, () => {
  const { projects, layouts: all, at } = layouts();
  const says = (file: string, content: string, folder: string, expected: string | undefined, said: string) =>
    holding(file, content, () => assert.equal(projects.projectNow(folder), expected, said));
  const sub = all.find((l) => l.name === "submodule")!;
  const config = join(at.subGit!, "config");
  const text = readFileSync(config, "utf8");
  const spelled = sub.folder.replaceAll("\\", "/");
  for (const [line, expected] of [
    ["worktree = ../../../elsewhere", undefined],
    ["worktree = ../../../../source", undefined],
    ["worktree = ", undefined],
    ["worktree", undefined],
    ["", undefined],
    ["[other]\n\tworktree = ../../../sub", undefined],
    ['[core "x"]\n\tworktree = ../../../sub', undefined],
    ["worktree = ../../../sub\n\tworktree = ../../../elsewhere", undefined],
    ["worktree = ../../../elsewhere\n\tworktree = ../../../sub", sub.project],
    ['worktree = "../../../sub" ; where git left it', sub.project],
    [`WorkTree=${spelled}`, sub.project],
    [`[Core] worktree = "${sub.folder.replaceAll("\\", "\\\\")}"`, sub.project],
  ] as const)
    says(
      config,
      text.replace(/worktree = .*/, () => line),
      sub.folder,
      expected,
      JSON.stringify(line),
    );
  // Git keeps the setting in config.worktree once a checkout has settings of its own.
  const more = join(at.subGit!, "config.worktree");
  writeFileSync(more, "[core]\n\tworktree = ../../../sub\n");
  says(config, text.replace(/worktree = .*/, ""), sub.folder, sub.project, "config.worktree");
  rmSync(more);
  // As `git init --separate-git-dir` leaves it, nothing says whose the folder is: this checkout's, or that of any
  // worktree whose .git file came to name it. The rest of the app takes it for a project of its own.
  const separate = join(at.separateGit!, "config");
  says(separate, readFileSync(separate, "utf8").replace(/\tworktree = .*\n/, ""), at.separate!, undefined, "no core.worktree");
  assert.equal(projects.place(at.separate!)?.project?.id, at.separate);
  holding(all[0]!.files[0]!, `gitdir: ${at.separateGit}\n`, () => assert.equal(projects.projectNow(all[0]!.folder), undefined));
});

test("whether a folder may be in a project, asked from the project's side: what names it there, and nothing that only looks like it", real, () => {
  const { projects, linked, around, at } = layouts();
  const [dot, common, back] = linked.files as [string, string, string];
  const may = (folder: string, project: string) => projects.mayBeIn(folder, project);
  // Inside the project, inside a checkout its list names, and folders beside them.
  assert.deepEqual([may(join(linked.folder, "src"), at.repo!), may(join(at.repo!, "src"), at.repo!), may(linked.folder, around)], [true, true, true]);
  assert.deepEqual([may(folder("around", "linked-beside"), at.repo!), may(at.separate!, at.repo!), may(folder("nowhere"), at.repo!)], [false, false, false]);
  // Its folder doesn't answer any more (a drive that went away): as the list has it written.
  const away = `${linked.folder}-away`;
  renameSync(linked.folder, away);
  assert.equal(projects.projectNow(linked.folder), undefined);
  assert.deepEqual([may(linked.folder.toUpperCase(), at.repo!), may(linked.folder, at.source!)], [true, false]);
  // Moved by hand: its own .git file still names the list, also once git has pruned the entry.
  const admin = dirname(back);
  const pruned = join(root, "pruned");
  renameSync(admin, pruned);
  writeFileSync(join(away, ".git"), readFileSync(join(away, ".git"), "utf8"));
  assert.deepEqual([projects.projectNow(away), may(join(away, "src"), at.repo!), may(away, at.source!)], [undefined, true, false]);
  renameSync(pruned, admin);
  renameSync(away, linked.folder);
  assert.equal(projects.projectNow(linked.folder), linked.project);
  // A damaged entry in the project's own list claims no folder it doesn't name.
  for (const text of ["", "C:\n", "C:/\n", `${dirname(root)}\n`, `${root}\n`, `${around}\n`, linked.folder, ".\n", "..\n"])
    holding(back, text, () => assert.deepEqual([may(at.separate!, at.repo!), may(folder("nowhere"), at.repo!)], [false, false], JSON.stringify(text)));
  // Where the ordinary placement puts it counts too: a commondir that names another repository.
  holding(common, `${join(at.source!, ".git")}\n`, () => {
    assert.equal(projects.place(join(linked.folder, "src"))?.project?.id, at.source);
    assert.deepEqual([may(linked.folder, at.source!), may(linked.folder, at.repo!), may(linked.folder, at.bare!)], [true, true, false]);
  });
  // Nothing on either side: its .git file is empty and the list has no entry.
  renameSync(admin, pruned);
  holding(dot, "", () => assert.equal(may(linked.folder, at.repo!), false));
  renameSync(pruned, admin);
});

test("read while another program writes them, the files never give another project", real, async () => {
  const { projects, layouts: all } = layouts();
  for (const l of [all[0]!, all[3]!]) {
    // Each file is truncated and written again in two halves, as fast as it goes, until told to stop.
    const stop = new Int32Array(new SharedArrayBuffer(8));
    const writer = new Worker(
      `const { workerData: { files, stop } } = require("node:worker_threads"); const fs = require("node:fs");
       const whole = files.map((f) => fs.readFileSync(f, "utf8"));
       while (Atomics.wait(stop, 0, 0, 1) === "timed-out") files.forEach((f, i) => {
         const fd = fs.openSync(f, "w"); const half = whole[i].length >> 1;
         fs.writeSync(fd, whole[i].slice(0, half)); fs.writeSync(fd, whole[i].slice(half)); fs.closeSync(fd);
         Atomics.add(stop, 1, 1);
       });`,
      { eval: true, workerData: { files: l.files, stop } },
    );
    const done = new Promise((resolve, reject) => writer.once("exit", resolve).once("error", reject));
    const answers = new Set<string | null | undefined>();
    while (Atomics.load(stop, 1) === 0) await Promise.race([done.then(() => assert.fail("the writer stopped")), new Promise((r) => setTimeout(r, 1))]);
    for (let n = 0; n < 300; n++) answers.add(projects.projectNow(l.folder));
    Atomics.store(stop, 0, 1);
    await done;
    answers.delete(undefined);
    assert.deepEqual(
      [...answers].filter((a) => a !== l.project),
      [],
      l.name,
    );
    assert.equal(projects.projectNow(l.folder), l.project, "and once it is written, its project again");
  }
  // Half written, and held open: what a reader finds in the middle of it.
  const file = all[0]!.files[1]!;
  const text = readFileSync(file, "utf8");
  const fd = openSync(file, "w");
  writeSync(fd, text.slice(0, 2));
  assert.equal(projects.projectNow(all[0]!.folder), undefined);
  writeSync(fd, text.slice(2));
  closeSync(fd);
  assert.equal(projects.projectNow(all[0]!.folder), all[0]!.project);
});
