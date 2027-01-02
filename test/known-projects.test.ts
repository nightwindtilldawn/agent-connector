// Projects.onlyProject asks every project the ledger names whether a folder may be its own (PROJECT_COLUMNS,
// src/migrations.ts; docs/team.md, "Which project a leader is in"): whichever table names it, and without reading a
// long list of worktrees again while nothing in it changed.
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, test } from "node:test";
import { openDb } from "../src/db.ts";
import { Projects } from "../src/messaging/projects.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-known-projects-")));
after(() => rmSync(root, { recursive: true, force: true }));
const folder = (...parts: string[]) => {
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
/** A repository, by what git itself needs of one. */
function repository(...parts: string[]) {
  for (const part of ["objects", "refs"]) folder(...parts, ".git", part);
  writeFileSync(join(root, ...parts, ".git", "HEAD"), "ref: refs/heads/main\n");
  return join(root, ...parts);
}
/** Its list of worktrees names a folder that has no .git file. Written a while ago, as most are. */
function lists(repo: string, name: string, checkout: string, ago = 3600) {
  const entry = join(repo, ".git", "worktrees", name);
  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, "gitdir"), `${join(checkout, ".git")}\n`);
  const at = Date.now() / 1000 - ago;
  utimesSync(join(entry, "gitdir"), at, at);
}

/** Columns of a folder that isn't a project's id, or of an id nothing can be asked by. Each says why. */
const NOT_A_PROJECT: Record<string, string> = {
  "agent_projects_unregistered.root":
    "a folder the owner took out of the projects while a run was open there: it claims nothing (Projects.stands), and that run names it",
  "knowledge_candidate_requests.project": "a keyed digest of the project, from which no folder can be read",
  "knowledge_read_debits.project": "a keyed digest of the project, from which no folder can be read",
  "knowledge_enrollments.directory_identity": "the identity of the folder in root, not a path",
  "initiative_roots.root": "a row for each folder ever registered, kept after that is withdrawn; those decided about are in initiative_incarnations",
  "sessions.cwd": "the folder a recorded session worked in, which says nothing of a project",
  // The project coordinator's records (ADR 0012). Storage writes an authority only for a live designation of the same
  // project, an act and an escalation only under an authority, and the engine writes an approval and an order only
  // with their act: work_designations names the project of each.
  "team_coordination.project": "the project of the coordinator's designation, which work_designations names",
  "team_coordination_acts.project": "the project of the authority an act was recorded under, which work_designations names",
  "team_coordination_approvals.project": "the project of the authority a plan was approved under, which work_designations names",
  // A leader's question to its coordinator: storage writes one only under an authority of that project.
  "team_coordination_requests.project": "the project of the authority a leader asked its coordinator under, which work_designations names",
  // Kept after its designation is gone. Storage wrote it for a designation whose scope is a workstream of that
  // project, and a workstream is never removed.
  "team_coordination_parts.project": "the project of a workstream a session had a role for, which workstreams names",
  "team_escalations.project": "the project of the authority an escalation was raised under, which work_designations names",
  "team_priorities.project": "the project of the authority the order was set under, which work_designations names",
  "team_turn_revisions.project": "a counter storage keeps for a project of team_runs, which names it",
  "team_folder_looks.folder": "a folder looked at because its project has Team on, which is one of that project's settings",
  "team_hold_folders.folder": "a folder a run's session worked in, which says nothing of a project",
  "team_plans.folder": "the identity of the project's folder, not a path",
  "team_prompt_handoffs.folder": "the original delivery checkout. Its project is recorded alongside it",
  "team_turns.folder": "the folder of a session of the run's own project",
  "team_unbound_places.folder": "the verified delivery checkout. Its project is recorded alongside it",
  "team_wakes.folder_since": "a time",
  "turn_records.folder": "the folder a turn began in, which says nothing of a project",
  "workstream_bindings.root": "a checkout; its project is beside it",
  "workstream_sightings.root": "a checkout; its project is in workstream_bindings",
};

test("a project the ledger names in any column is asked whether a folder may be its own: a new column is listed in PROJECT_COLUMNS, or here with a reason", () => {
  const db = openDb(":memory:");
  const [around, theirs] = [repository("any", "around"), repository("any", "theirs")];
  const lost = folder("any", "around", "lost");
  lists(theirs, "lost", lost);
  const projects = new Projects(db);
  assert.deepEqual([projects.projectNow(lost), projects.onlyProject(lost)], [around, around], "nothing in the ledger names the other project");
  // Any row can be written: what is looked at is where a project's name is read, not what a table takes.
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'").all()) db.exec(`DROP TRIGGER ${name}`);
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON");
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const columns = tables.flatMap(({ name }) =>
    db
      .prepare("SELECT name, type FROM pragma_table_xinfo(?) WHERE hidden = 0")
      .all(name as string)
      .map((c) => ({ table: name as string, column: c.name as string, type: c.type as string })),
  );
  // A task keeps its project in its body.
  const inBody = ["work_tasks.body", "work_task_history.body"];
  const named = columns
    .map((c) => `${c.table}.${c.column}`)
    .filter((c) => /project|root|repository|folder|workspace|cwd|director/i.test(c.split(".")[1]!) || inBody.includes(c));
  assert.deepEqual(
    [...inBody, ...Object.keys(NOT_A_PROJECT)].filter((c) => !named.includes(c)),
    [],
  );
  const asked = named.filter((c) => {
    const [table, column] = c.split(".") as [string, string];
    const row = columns.filter((x) => x.table === table);
    const says = (project: string) => (inBody.includes(c) ? JSON.stringify({ project }) : project);
    const write = (project: string) =>
      db
        .prepare(`INSERT INTO ${table}(${row.map((x) => x.column).join(", ")}) VALUES (${row.map(() => "?").join(", ")})`)
        .run(...row.map((x) => (x.column === column ? says(project) : x.type === "INTEGER" ? 1 : "{}")));
    db.exec(`DELETE FROM ${table}`);
    write(theirs);
    const answer = projects.onlyProject(lost);
    db.exec(`DELETE FROM ${table}`);
    assert.equal(projects.onlyProject(lost), around);
    assert.ok(answer === undefined || answer === around);
    return answer === undefined;
  });
  assert.deepEqual(
    named.filter((c) => !asked.includes(c)),
    named.filter((c) => c in NOT_A_PROJECT),
  );
});

test("a name in the ledger that is no folder now is nobody to ask", () => {
  const db = openDb(":memory:");
  const around = repository("nobody", "around");
  const theirs = repository("nobody", "theirs");
  const lost = folder("nobody", "around", "lost");
  lists(theirs, "lost", lost);
  const projects = new Projects(db);
  // No project at all, and a repository that is gone.
  const names = ["", join(root, "nobody", "gone"), join(lost, "gone")];
  // Names that would lead to whatever folder the engine was started in, here the other repository.
  names.push(".", "..\\theirs", theirs.slice(0, 2), theirs.slice(2));
  for (const name of names) db.prepare("INSERT INTO agent_project_directions(from_project, to_project, replies, created_at) VALUES (?, 'x', 0, 1)").run(name);
  const started = process.cwd();
  process.chdir(theirs);
  try {
    assert.equal(projects.onlyProject(lost), around);
    projects.allow(theirs, "x");
    assert.equal(projects.onlyProject(lost), undefined);
  } finally {
    process.chdir(started);
  }
});

test("a worktree is known by any path that leads to it: a link, and the folder's own", () => {
  const db = openDb(":memory:");
  const around = repository("linked", "around");
  const theirs = repository("linked", "theirs");
  const lost = folder("linked", "around", "lost");
  const deep = folder("linked", "around", "lost", "src");
  const link = join(root, "linked", "link");
  symlinkSync(lost, link, "junction");
  const projects = new Projects(db);
  projects.allow(theirs, around);
  const asked = [lost, deep, link, join(link, "src")];
  const answers = () => asked.map((f) => projects.onlyProject(f));
  for (const checkout of [link, lost, lost.toUpperCase()]) {
    lists(theirs, "lost", checkout);
    assert.deepEqual(answers(), [undefined, undefined, undefined, undefined], checkout);
  }
  // Another folder, one the same path would continue, and one that isn't there.
  for (const checkout of [folder("linked", "other"), folder("linked", "around", "los"), join(root, "linked", "never")]) {
    lists(theirs, "lost", checkout);
    assert.deepEqual(answers(), [around, around, around, around], checkout);
  }
});

test("a project's list of worktrees is read once, and again only where it changed; a change is seen at the next question", () => {
  const db = openDb(":memory:");
  const around = repository("long", "around");
  const theirs = repository("long", "theirs");
  const projects = new Projects(db);
  projects.allow(theirs, around);
  const sizes = [40, 200];
  const lost = folder("long", "around", "lost");
  const deep = folder("long", "around", "lost", "src");
  const plain = folder("long", "around", "src");
  const counts = { read: 0, resolved: 0 };
  const real = { read: fs.readFileSync, native: fs.realpathSync.native };
  const within = (path: unknown) => String(path).startsWith(join(theirs, ".git", "worktrees") + sep);
  fs.readFileSync = ((...args: Parameters<typeof real.read>) => {
    if (within(args[0])) counts.read++;
    return real.read(...args);
  }) as typeof fs.readFileSync;
  fs.realpathSync.native = ((...args: Parameters<typeof real.native>) => {
    counts.resolved++;
    return real.native(...args);
  }) as typeof fs.realpathSync.native;
  syncBuiltinESMExports();
  try {
    const ask = (path: string) => {
      Object.assign(counts, { read: 0, resolved: 0 });
      return projects.onlyProject(path);
    };
    let had = 0;
    const resolved: number[] = [];
    for (const size of sizes) {
      for (; had < size; had++) lists(theirs, `w${had}`, folder("long", "trees", `w${had}`));
      assert.equal(ask(plain), around);
      assert.equal(ask(plain), around);
      assert.equal(counts.read, 0, "nothing changed, so no entry is read again");
      resolved.push(counts.resolved);
    }
    assert.equal(resolved[0], resolved[1], "and no more paths are resolved for a longer list");
    // An entry added, one whose folder was moved (git rewrites the entry in place), and one pruned.
    assert.equal(ask(deep), around);
    lists(theirs, "added", lost);
    assert.deepEqual([ask(deep), counts.read], [undefined, 1]);
    assert.deepEqual([ask(plain), counts.read], [around, 0]);
    lists(theirs, "added", folder("long", "elsewhere"), 1800);
    assert.deepEqual([ask(deep), counts.read], [around, 1]);
    lists(theirs, "w7", lost, 1800);
    assert.deepEqual([ask(deep), counts.read], [undefined, 1]);
    rmSync(join(theirs, ".git", "worktrees", "w7"), { recursive: true });
    assert.deepEqual([ask(deep), counts.read], [around, 0]);
    // One written just now, here a minute ahead so that a slow run can't outlast it, can be written again within the
    // same tick of the disk's clock: it isn't relied on yet.
    lists(theirs, "w8", folder("long", "elsewhere"), -60);
    assert.deepEqual([ask(deep), counts.read], [around, 1]);
    assert.deepEqual([ask(deep), counts.read], [around, 1]);
    // The repository gone and back again.
    renameSync(theirs, `${theirs}-away`);
    assert.equal(ask(deep), around);
    lists(`${theirs}-away`, "w9", lost, 1800);
    renameSync(`${theirs}-away`, theirs);
    assert.equal(ask(deep), undefined);
  } finally {
    fs.readFileSync = real.read;
    fs.realpathSync.native = real.native;
    syncBuiltinESMExports();
  }
});
