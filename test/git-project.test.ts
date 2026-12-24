// Projects.whereNow, the Team rules' question of which projects a folder may belong to (docs/team.md, "The turn
// limit"), and its strict lookup, projectNow: a project, none, or undefined for "can't be told". Real repositories, made
// with git in a temporary folder. Whole, each is in the project the rest of the app places it in, and no other claims it.
// Then its files are broken in every way a file can be: its true project is one it may belong to, or still claims it,
// so a run there is never passed.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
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
import { dirname, join, resolve, sep } from "node:path";
import { after, test } from "node:test";
import { Worker } from "node:worker_threads";
import { type Db, openDb } from "../src/db.ts";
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
}
type Whole = Omit<Layout, "files">;
const ledgers = new Map<Projects, Db>();
let made: {
  projects: Projects;
  around: string;
  plain: Layout;
  /** Those whose files are broken below. */
  layouts: Layout[];
  /** Every other layout that git works in. */
  others: Whole[];
  linked: Layout;
  at: Record<string, string>;
} | null = null;
function layouts() {
  if (made) return made;
  const around = folder("around");
  const at = Object.fromEntries(["repo", "source", "super", "separate", "kept"].map((n) => [n, folder("around", n)])) as Record<string, string>;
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
  // Inside the repository's own checkout: each is a project of its own there, except a worktree of the repository itself.
  at.innerGit = tree("inner-separate-git");
  at.innerSeparate = folder("around", "repo", "inner-separate");
  git(at.innerSeparate, "init", "-q", `--separate-git-dir=${at.innerGit}`);
  at.innerRepo = folder("around", "repo", "inner-repo");
  git(at.innerRepo, "init", "-q");
  git(at.bare, "worktree", "add", "-q", "-b", "inner-tree", join(at.repo!, "inner-linked"));
  git(at.repo!, "worktree", "add", "-q", "-b", "three", join(at.repo!, "inner-own"));
  // A Git folder kept elsewhere that is itself named .git, and one that names its checkout back.
  at.named = folder("around", "named");
  git(at.named, "init", "-q", `--separate-git-dir=${join(at.kept!, ".git")}`);
  at.told = folder("around", "told");
  git(at.told, "init", "-q", `--separate-git-dir=${tree("told-git")}`);
  git(at.told, "config", "core.worktree", at.told);
  // A bare repository kept inside the folder its worktrees are in, named by a .git file there.
  at.dotBare = join(folder("around", "dot-bare"), ".bare");
  git(around, "clone", "-q", "--bare", at.source!, at.dotBare);
  writeFileSync(join(tree("dot-bare"), ".git"), "gitdir: ./.bare\n");
  git(tree("dot-bare"), "worktree", "add", "-q", "-b", "dot-tree", join(tree("dot-bare"), "main"));
  // A .git that is a link to the Git folder.
  git(folder("around", "junction"), "init", "-q");
  renameSync(join(tree("junction"), ".git"), tree("junction-git"));
  symlinkSync(tree("junction-git"), join(tree("junction"), ".git"), "junction");
  // A worktree moved without telling git, and one copied: git works in both, and its list names the first folder only.
  git(at.repo!, "worktree", "add", "-q", "-b", "four", tree("before-the-move"));
  renameSync(tree("before-the-move"), tree("moved"));
  cpSync(tree("linked"), tree("copied"), { recursive: true });
  const admin = (common: string, name: string) => ["commondir", "gitdir"].map((f) => join(common, "worktrees", name, f));
  const linked = (name: string, project: string, common: string): Layout => ({
    name,
    folder: tree(name),
    project,
    files: [join(tree(name), ".git"), ...admin(common, name)],
  });
  const own = (name: string, dir: string): Layout => ({ name, folder: dir, project: dir, files: [join(dir, ".git")] });
  // Git hides these whatever that setting says.
  for (const dir of [at.sub, at.separate!, at.innerSeparate]) execFileSync("attrib", ["-h", join(dir, ".git")]);
  const repoGit = join(at.repo!, ".git");
  // Newer git writes these itself when asked to; the same files are written here for any git.
  const relative = linked("linked-2", at.repo!, repoGit);
  writeFileSync(relative.files[0]!, "gitdir: ../repo/.git/worktrees/linked-2\n");
  writeFileSync(relative.files[2]!, "../../../../linked-2/.git\n");
  const db = openDb(":memory:");
  const projects = new Projects(db);
  ledgers.set(projects, db);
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
      own("submodule", at.sub),
      own("separate", at.separate!),
      own("inner-separate", at.innerSeparate),
      {
        ...linked("inner-linked", at.bare, at.bare),
        folder: join(at.repo!, "inner-linked"),
        files: [join(at.repo!, "inner-linked", ".git"), ...admin(at.bare, "inner-linked")],
      },
    ],
    others: [
      { name: "inner-repo", folder: at.innerRepo, project: at.innerRepo },
      { name: "inner-own", folder: join(at.repo!, "inner-own"), project: at.repo! },
      { name: "named", folder: at.named, project: at.named },
      { name: "told", folder: at.told, project: at.told },
      { name: "dot-bare", folder: tree("dot-bare"), project: tree("dot-bare") },
      { name: "dot-bare/main", folder: join(tree("dot-bare"), "main"), project: at.dotBare },
      { name: "junction", folder: tree("junction"), project: tree("junction") },
      { name: "moved", folder: tree("moved"), project: at.repo! },
      { name: "copied", folder: tree("copied"), project: at.repo! },
    ],
  };
  return made;
}

/** Whether a run in this project has a say in what reaches a session in the folder: it may belong to it, or it claims it. */
function may(folder: string, project: string) {
  const where = layouts().projects.whereNow(folder);
  return where.projects.includes(project) || where.claimedBy(project);
}

/** An open run in a project, as src/team-runs.ts leaves one. The Team rules only ask of a project that has one. */
function openRun(projects: Projects, project: string) {
  const db = ledgers.get(projects)!;
  const id = `run-${project}`;
  if (!db.prepare("SELECT 1 FROM work_roles WHERE id = 'leads'").get())
    db.prepare(`INSERT INTO work_roles(id, schema, label, actions, exclusive) VALUES ('leads', 'role/1', 'leads', '["oversee","propose"]', 0)`).run();
  db.prepare(
    `INSERT INTO work_project_settings(project, mode, acceptance, offers, review_separation, review_trust, team, limits, updated_at)
     VALUES (?, 'ask', 'owner', 'owner', 'session', 'corroborated', 'ask', '{}', 1)`,
  ).run(project);
  db.prepare(
    `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
     VALUES (?, ?, 'a:1', 'a', 'leads', 'leads', 'role/1', '["oversee","propose"]', 0, 'live', 1)`,
  ).run(id, project);
  db.prepare("INSERT INTO team_runs(id, project, leader, goal, state, turn_limit, started_at) VALUES (?, ?, ?, 'g', 'running', 5, 1)").run(id, project, id);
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

test("every layout git works in is in the project the rest of the app places it in, and no other project's side claims it", real, () => {
  const { projects, plain, layouts: all, others, around, at } = layouts();
  const every: Whole[] = [plain, ...all, ...others];
  const ids = [...new Set([around, at.source!, at.super!, at.kept!, ...every.map((l) => l.project)])];
  const only = (f: string, project: string, said: string) => {
    assert.equal(projects.projectNow(f), project, `${said}: ${f}`);
    assert.equal(projects.placeUncached(f)?.project?.id, project, `${said}: ${f}`);
    assert.deepEqual(projects.whereNow(f).projects, [project], `${said}: ${f}`);
    assert.deepEqual(
      [...new Set([...ids, project])].filter((id) => may(f, id)),
      [project],
      `${said}: ${f}`,
    );
  };
  for (const l of every) {
    const deep = join(l.folder, "src", "deep");
    mkdirSync(deep, { recursive: true });
    for (const f of [l.folder, deep, deep.toUpperCase()]) only(f, l.project, l.name);
    // A registered folder inside is its own project, whatever the repository around it looks like.
    const inner = join(l.folder, "registered");
    mkdirSync(inner);
    assert.ok(projects.register(inner).ok);
    assert.equal(projects.projectNow(inner), inner, l.name);
    const dot = (l as Layout).files?.[0];
    if (dot) for (const text of ["", null]) holding(dot, text, () => only(inner, inner, l.name));
    projects.unregister(inner);
  }
  only(folder("around", "ordinary"), around, "no repository");
  // Inside a Git folder there is no checkout: the project is the one around it.
  for (const dir of [at.bare!, at.separateGit!, at.innerGit!]) for (const f of [dir, join(dir, "refs")]) only(f, around, "a Git folder");
  only(join(at.repo!, ".git", "hooks"), at.repo!, "a checkout's own Git folder");
  only(join(at.subGit!, "refs"), at.super!, "a submodule's Git folder");
  only(join(at.dotBare!, "refs"), dirname(at.dotBare!), "a bare repository inside the folder that names it");
  assert.equal(projects.projectNow(folder("nowhere", "deep")), null, "no repository and no registered folder");
});

test("what the .git file, commondir and gitdir can hold: the true project, or that project may still have it", real, () => {
  const { projects, layouts: all, at } = layouts();
  for (const l of all) {
    const [dot, common, back] = l.files as [string, string?, string?];
    const says = (file: string, what: string, content: string | null, expected: string | null | undefined) =>
      holding(file, content, () => {
        const said = `${l.name}: ${file} ${what}`;
        assert.equal(projects.projectNow(l.folder), expected, said);
        if (what.startsWith("naming ")) return;
        // With one file damaged or gone, the project it is truly in still has a say; one it was never in doesn't.
        assert.equal(may(l.folder, l.project), true, said);
        for (const other of [at.source!, at.bare!, at.separateGit!].filter((o) => o !== l.project))
          assert.equal(may(l.folder, other), false, `${said}: ${other}`);
      });
    const whole = new Map(l.files.map((f) => [f, readFileSync(f, "utf8")]));
    const target = whole.get(dot)!.slice("gitdir: ".length, -1);
    for (const [file, text] of whole) {
      // What gitdir says never changes which repository the other two name.
      const unsure = file === back ? l.project : undefined;
      says(file, "as it is", text, l.project);
      says(file, "with Windows line ends", text.replace("\n", "\r\n"), l.project);
      says(file, "empty", "", unsure);
      for (const blank of ["\n", " ", " \n", "\t\r\n", "\n\n", "\0\0\0\0", "\0\n"]) says(file, `blank ${JSON.stringify(blank)}`, blank, unsure);
      says(file, "without its last newline, which git doesn't need", text.slice(0, -1), l.project);
      says(file, "more than one line", `${text}${text}`, unsure);
      says(file, "a line before it", `x\n${text}`, unsure);
      says(file, "with a byte order mark", `\ufeff${text}`, unsure);
      says(file, "a folder", "folder", unsure);
      const prefix = file === dot ? "gitdir: " : "";
      says(file, "a path that doesn't exist", `${prefix}${join(root, "gone")}\n`, unsure);
      says(file, "itself", `${prefix}${file}\n`, unsure);
      says(file, "its own folder", `${prefix}.\n`, unsure);
      says(file, "outside any repository", `${prefix}${folder("nowhere")}\n`, unsure);
      says(file, "an ordinary folder", `${prefix}${join(at.repo!, "src")}\n`, unsure);
      for (const other of [at.source!, join(at.source!, ".git"), join(at.repo!, ".git"), at.bare!, at.subGit!, at.separateGit!]) {
        // A genuine repository named by the .git file makes it a checkout of its own, as git itself and the rest of the
        // app go by it. Cut off at the repository whose list has it, that one still claims it. commondir is tied to the
        // folder it is in, so only its own repository will do.
        const its = common && resolve(dirname(common), whole.get(common)!.trim()) === other;
        const expected = file === back || (file === common && its) ? l.project : file === dot && other !== at.source ? l.folder : undefined;
        says(file, `naming ${other}`, `${prefix}${other}\n`, expected);
        if (file === dot && its) holding(dot, `gitdir: ${other}\n`, () => assert.equal(may(l.folder, l.project), true, `${l.name}: cut off at ${other}`));
      }
    }
    for (const wrong of ["", "gitdir:", "gitdir=", "gitdir ", "Gitdir: ", " gitdir: ", "worktree: ", "ref: "])
      says(dot, `prefix ${JSON.stringify(wrong)}`, `${wrong}${target}\n`, undefined);
    // Missing: with no .git file the folder is part of what is around it, as for the rest of the app.
    let around: string | undefined;
    holding(dot, null, () => (around = projects.placeUncached(l.folder)?.project?.id));
    assert.ok(around && around !== l.project);
    says(dot, "missing", null, around);
    if (common && back) {
      says(common, "missing", null, undefined);
      says(back, "missing", null, l.project);
    }
  }
  // Another worktree's administrative folder. In this repository, it is the same project. In another, git and the rest
  // of the app go by it, but nothing there names this folder, and its own repository still does.
  const [one, two, bare] = all as [Layout, Layout, Layout];
  holding(one.files[0]!, `gitdir: ${dirname(two.files[1]!)}\n`, () => assert.equal(projects.projectNow(one.folder), one.project));
  holding(one.files[0]!, `gitdir: ${dirname(bare.files[1]!)}\n`, () => {
    assert.equal(projects.projectNow(one.folder), bare.project);
    assert.deepEqual([may(one.folder, one.project), may(one.folder, at.source!)], [true, false]);
  });
});

test("cut off anywhere, with or without a newline after the cut, each file gives the true project, or that project may still have it", real, () => {
  const { projects, layouts: all } = layouts();
  for (const l of all)
    for (const file of l.files) {
      const text = readFileSync(file, "utf8");
      const wrong: string[] = [];
      holding(file, "", () => {
        // A cut inside the temporary folder's own path names folders that aren't this test's: a few are enough.
        const at = text.replaceAll("/", "\\").indexOf(root);
        const above = at < 0 ? 12 : at + dirname(root).length;
        for (let n = 0; n < text.length - 1; n += n === 12 ? above - 11 : 1)
          for (const end of ["", "\n"]) {
            writeFileSync(file, text.slice(0, n) + end);
            const where = projects.whereNow(l.folder);
            if (!where.projects.includes(l.project) && !where.claimedBy(l.project))
              wrong.push(`${JSON.stringify(text.slice(0, n) + end)} -> ${where.projects}`);
          }
      });
      assert.deepEqual(wrong, [], `${l.name}: ${file}`);
      assert.equal(projects.projectNow(l.folder), l.project);
    }
});

test("a repository whose .git is gone, or missing what git needs, still has its checkout and its worktrees; one whose folder is gone has none", real, () => {
  const { projects, plain, layouts: all, around, at } = layouts();
  const linked = all.filter((l) => l.project === plain.project);
  const strangers = [at.separate!, at.innerSeparate!, at.innerRepo!, join(at.repo!, "inner-linked"), folder("around", "ordinary"), at.bare!];
  const inside = join(plain.folder, "src");
  const its = [inside, plain.folder, ...linked.map((l) => l.folder)];
  for (const part of ["", "HEAD", "objects", "refs"]) {
    const here = join(plain.folder, ".git", part);
    const away = join(root, "away");
    renameSync(here, away);
    try {
      // Without a .git at all the checkout is part of the folder around it, as for the rest of the app.
      assert.equal(projects.projectNow(inside), part ? undefined : around, part);
      for (const l of linked) assert.equal(projects.projectNow(l.folder), undefined, `${l.name} ${part}`);
      for (const f of its) assert.equal(may(f, plain.project), true, `${part}: ${f}`);
      for (const f of strangers) assert.equal(may(f, plain.project), false, `${part}: ${f}`);
    } finally {
      renameSync(away, here);
    }
  }
  // Its folder gone from a drive that is there, or on a drive that isn't.
  const away = `${plain.folder}-away`;
  const one = linked[0]!;
  renameSync(plain.folder, away);
  try {
    assert.deepEqual([projects.projectNow(one.folder), may(one.folder, plain.project)], [undefined, false]);
  } finally {
    renameSync(away, plain.folder);
  }
  assert.equal(may(one.folder, plain.project), true);
  const drive = [..."QRSTUVWXYZ"].map((d) => `${d}:\\`).find((d) => !existsSync(d));
  if (drive) assert.equal(may(join(drive, "repo", "src"), join(drive, "repo")), true, "a drive that isn't there");
});

test("a registered folder is a project only while it is registered: unregistered, it claims nothing", real, () => {
  const { projects, plain, linked, around } = layouts();
  for (const parent of [around, plain.folder, linked.folder]) {
    const project = parent === linked.folder ? linked.project : parent;
    const inner = join(parent, "for-a-while");
    mkdirSync(join(inner, "src"), { recursive: true });
    const says = () =>
      [inner, join(inner, "src")].map((f) => [projects.projectNow(f), may(f, inner), projects.whereNow(f).claimedBy(inner, true), may(f, project)]);
    const without = [project, false, false, true];
    assert.ok(projects.register(inner).ok);
    openRun(projects, inner);
    assert.deepEqual(says(), [
      [inner, true, true, false],
      [inner, true, true, false],
    ]);
    projects.unregister(inner);
    assert.deepEqual(says(), [without, without]);
  }
});

test("a worktree git has forgotten is still claimed by the repository its .git file names, also a bare one, registered once or not", real, () => {
  const { projects, layouts: all, at } = layouts();
  for (const l of all.filter((l) => l.files[1])) {
    const admin = dirname(l.files[1]!);
    const pruned = join(root, "forgotten");
    const claimed = () => {
      renameSync(admin, pruned);
      try {
        assert.equal(projects.projectNow(l.folder), undefined, l.name);
        assert.deepEqual([may(l.folder, l.project), may(l.folder, at.source!)], [true, false], l.name);
      } finally {
        renameSync(pruned, admin);
      }
    };
    claimed();
    // Unregistered, a repository is a project still, also when it has no checkout of its own.
    assert.ok(projects.register(l.project).ok);
    claimed();
    projects.unregister(l.project);
    claimed();
  }
});

test("a .git that is a folder where the file was", real, () => {
  const { projects, linked } = layouts();
  const dot = linked.files[0]!;
  const text = readFileSync(dot);
  const instead = (make: () => void, expected: string | undefined, say: boolean, said: string) => {
    rmSync(dot);
    make();
    try {
      assert.deepEqual([projects.projectNow(linked.folder), may(linked.folder, linked.project)], [expected, say], said);
    } finally {
      rmSync(dot, { recursive: true, force: true });
      writeFileSync(dot, text);
    }
  };
  instead(() => mkdirSync(dot), undefined, true, "an empty folder");
  instead(() => cpSync(dirname(linked.files[1]!), dot, { recursive: true }), undefined, true, "the administrative folder itself");
  // A repository really made there is the folder's own, though the list still names it.
  instead(() => git(linked.folder, "init", "-q"), linked.folder, false, "a repository of its own");
  assert.equal(projects.projectNow(linked.folder), linked.project);
});

test("a link in each place: the folder's own project always has a say, so has the one the ordinary placement names, and no other", real, () => {
  const { projects, layouts: all, at } = layouts();
  const others = [at.source!, at.super!, at.innerRepo!, folder("around", "ordinary")];
  let checked = 0;
  /** `make` puts a link where `path` was, which leads to it, or to what it says. */
  const linkedAt = (l: Whole, path: string, said: string, make: (moved: string) => string | null, folderNow = l.folder, own = l.project) => {
    const moved = join(root, "moved-for-a-link");
    renameSync(path, moved);
    try {
      const target = make(moved);
      const kind = target && lstatSync(target, { throwIfNoEntry: false })?.isFile() ? "file" : "junction";
      try {
        if (target) symlinkSync(target, path, kind);
      } catch (error) {
        // A link to a file needs a right that not every Windows account has.
        if ((error as NodeJS.ErrnoException).code === "EPERM" && kind === "file") return;
        throw error;
      }
      const works = spawnSync("git", ["-c", "safe.directory=*", "status", "--short"], { cwd: folderNow }).status === 0;
      const ordinary = projects.placeUncached(folderNow)?.project?.id;
      const where = projects.whereNow(folderNow);
      const what = `${l.name}: ${said} (git ${works ? "works" : "doesn't work"} there): ${JSON.stringify(where)}`;
      assert.equal(may(folderNow, own), true, what);
      if (ordinary) assert.ok(where.projects.includes(ordinary), what);
      for (const other of others.filter((o) => o !== own && o !== ordinary && !l.folder.startsWith(o + sep)))
        assert.equal(may(folderNow, other), false, `${what}: ${other}`);
      checked++;
    } finally {
      if (lstatSync(path, { throwIfNoEntry: false })) rmSync(path);
      renameSync(moved, path);
    }
  };
  for (const l of all) {
    const [dot, common, back] = l.files as [string, string?, string?];
    linkedAt(l, dot, "its .git file", (moved) => moved);
    linkedAt(l, dot, "its .git, to nothing", () => join(root, "gone"));
    linkedAt(l, dot, "its .git, to an ordinary folder", () => folder("nowhere"));
    // The checkout itself, reached by a link, and by the path that was there before.
    linkedAt(l, l.folder, "the checkout", (moved) => moved, l.folder, common ? l.project : join(root, "moved-for-a-link"));
    if (!common || !back) continue;
    const admin = dirname(common);
    const repository = dirname(dirname(admin));
    linkedAt(l, dot, "its .git, to its administrative folder", () => admin);
    linkedAt(l, dot, "its .git, to its repository", () => repository);
    linkedAt(l, common, "commondir", (moved) => moved);
    linkedAt(l, back, "gitdir", (moved) => moved);
    linkedAt(l, admin, "its administrative folder", (moved) => moved);
    linkedAt(l, dirname(admin), "the list of worktrees", (moved) => moved);
    for (const part of ["objects", "refs"]) linkedAt(l, join(repository, part), part, (moved) => moved);
    // git worktree add writes the first; with the second, the .git can be a link and git works.
    for (const text of ["../..\n", `${repository}\n`])
      holding(common, text, () => linkedAt(l, dot, `its .git, to its administrative folder, with commondir ${JSON.stringify(text)}`, () => admin));
    assert.equal(projects.projectNow(l.folder), l.project);
  }
  assert.ok(checked > 60, String(checked));
});

test("a worktree git has forgotten is its repository's, also when its .git names the list through a link, or the list is one", real, () => {
  const { projects, linked, at } = layouts();
  const [dot, , back] = linked.files as [string, string, string];
  const admin = dirname(back);
  const list = dirname(admin);
  const away = join(root, "forgotten-too");
  const forgotten = (said: string) => {
    renameSync(admin, away);
    try {
      assert.equal(projects.projectNow(linked.folder), undefined, said);
      assert.deepEqual([may(linked.folder, linked.project), may(linked.folder, at.source!)], [true, false], said);
    } finally {
      renameSync(away, admin);
    }
  };
  const through = join(root, "through");
  symlinkSync(at.repo!, through, "junction");
  holding(dot, `gitdir: ${join(through, ".git", "worktrees", "linked")}\n`, () => {
    assert.equal(projects.projectNow(linked.folder), linked.project);
    forgotten("named through a link");
  });
  const moved = join(root, "moved-list");
  renameSync(list, moved);
  symlinkSync(moved, list, "junction");
  try {
    forgotten("the list is a link");
  } finally {
    rmSync(list);
    renameSync(moved, list);
  }
});

test("the worktrees of a repository whose .git is a link are the Git folder's project, as the rest of the app has it, and never the checkout's", real, () => {
  const { projects, around, at } = layouts();
  const checkout = join(around, "junction");
  const common = join(around, "junction-git");
  git(checkout, "commit", "-q", "--allow-empty", "-m", "first");
  const tree = join(around, "junction-linked");
  git(checkout, "worktree", "add", "-q", "-b", "junction-tree", tree);
  assert.deepEqual([projects.placeUncached(tree)?.project?.id, projects.projectNow(tree), projects.projectNow(checkout)], [common, common, checkout]);
  const says = (said: string) => assert.deepEqual([may(tree, common), may(tree, checkout), may(tree, at.source!)], [true, false, false], said);
  says("whole");
  const admin = join(common, "worktrees", "junction-linked");
  for (const file of [join(tree, ".git"), join(admin, "commondir"), join(admin, "gitdir")])
    for (const content of ["", null, `${join(root, "gone")}\n`]) {
      // Its .git gone or empty, only the list says whose it is.
      holding(file, content, () => says(`${file}: ${content}`));
    }
  const away = join(root, "forgotten-junction");
  renameSync(admin, away);
  says("forgotten");
  renameSync(away, admin);
});

test("a Git folder kept elsewhere is its checkout's own, whatever its config says", real, () => {
  const { projects, layouts: all, at } = layouts();
  const sub = all.find((l) => l.name === "submodule")!;
  const config = join(at.subGit!, "config");
  const text = readFileSync(config, "utf8");
  for (const line of ["worktree = ../../../sub", "worktree = ../../../elsewhere", "worktree = ../../../../source", "worktree = ", "worktree", ""])
    holding(
      config,
      text.replace(/worktree = .*/, () => line),
      () =>
        assert.deepEqual([projects.projectNow(sub.folder), projects.placeUncached(sub.folder)?.project?.id], [sub.project, sub.project], JSON.stringify(line)),
    );
  for (const content of ["", null, "folder"] as const) holding(config, content, () => assert.equal(projects.projectNow(sub.folder), sub.project));
});

test("whether a folder may be in a project, asked from the project's side: what names it there, and nothing that only looks like it", real, () => {
  const { projects, linked, around, at } = layouts();
  const [dot, common, back] = linked.files as [string, string, string];
  // Inside the project, inside a checkout its list names, and folders beside them. One that can be told is in one project only.
  assert.deepEqual([may(join(linked.folder, "src"), at.repo!), may(join(at.repo!, "src"), at.repo!), may(linked.folder, around)], [true, true, false]);
  holding(dot, "", () => assert.deepEqual([may(linked.folder, at.repo!), may(linked.folder, around)], [true, true]));
  assert.deepEqual([may(folder("around", "linked-beside"), at.repo!), may(at.separate!, at.repo!), may(folder("nowhere"), at.repo!)], [false, false, false]);
  // Its folder doesn't answer any more (a drive that went away): as the list has it written.
  const away = `${linked.folder}-away`;
  renameSync(linked.folder, away);
  assert.equal(projects.projectNow(linked.folder), undefined);
  assert.deepEqual([may(linked.folder.toUpperCase(), at.repo!), may(linked.folder, at.source!)], [true, false]);
  // Moved by hand, and git has pruned the entry: its own .git file still names the list.
  const admin = dirname(back);
  const pruned = join(root, "pruned");
  renameSync(admin, pruned);
  writeFileSync(join(away, ".git"), readFileSync(join(away, ".git"), "utf8"));
  assert.deepEqual([projects.projectNow(away), may(join(away, "src"), at.repo!), may(away, at.source!)], [undefined, true, false]);
  renameSync(pruned, admin);
  assert.equal(projects.projectNow(away), at.repo, "moved by hand, and not pruned");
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
