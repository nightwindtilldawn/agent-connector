// Where the workbench shows a session (src/session-projects.ts): the engine's own placement of its folder, on the
// real file system, and for a folder that is gone the nearest folder above it that still exists. Display only: the
// placement that authorizes (Projects.place) is asserted unchanged beside each case.
import "./empty-homes.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { SessionProjects, sessionProject } from "../src/session-projects.ts";
import type { SessionView } from "../src/api-types.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { DEFAULT_POLICY } from "../src/messaging/policy.ts";
import { Projects } from "../src/messaging/projects.ts";
import { freePort, wb, WORKBENCH_INSTANCE, WORKBENCH_KEY } from "./workbench-client.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-session-projects-")));
after(() => rmSync(root, { recursive: true, force: true }));
const windows = process.platform === "win32";
const hasGit = spawnSync("git", ["--version"]).status === 0;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
function dir(...parts: string[]) {
  const p = join(root, ...parts);
  mkdirSync(p, { recursive: true });
  return p;
}

test("a session is shown under the project its folder is in: a registered folder, a repository, a linked worktree's repository", {
  skip: !windows || !hasGit,
}, () => {
  const projects = new Projects(openDb(":memory:"));
  const registered = dir("a", "notes");
  assert.ok(projects.register(registered).ok);
  assert.equal(sessionProject(projects, join(registered, "deep", "..")), registered);
  assert.equal(sessionProject(projects, dir("a", "notes", "2026", "december")), registered);

  const repo = dir("a", "app");
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
  assert.equal(sessionProject(projects, dir("a", "app", "src")), repo);
  // A linked worktree outside the repository's folder still belongs to the repository it was added from.
  const away = join(root, "a", "elsewhere", "feature");
  mkdirSync(join(root, "a", "elsewhere"));
  git(repo, "worktree", "add", "-q", "-b", "feature", away);
  assert.equal(sessionProject(projects, away), repo);
  assert.equal(projects.place(away)?.workspace, away, "the placement that authorizes keeps the worktree as its workspace");

  // Outside every boundary, and with no folder at all: no project.
  assert.equal(sessionProject(projects, dir("a", "loose")), null);
  assert.equal(sessionProject(projects, null), null);
  assert.equal(sessionProject(projects, ""), null);
});

test("a folder that is gone is shown under the nearest folder above it that exists; the placement that authorizes still finds none", {
  skip: !windows || !hasGit,
}, () => {
  const projects = new Projects(openDb(":memory:"));
  const repo = dir("b", "app");
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");

  // A worktree inside the repository, removed after a session worked in it.
  const inside = join(repo, ".worktrees", "fix");
  git(repo, "worktree", "add", "-q", "-b", "fix", inside);
  const nested = join(inside, "src", "deep");
  mkdirSync(nested, { recursive: true });
  assert.equal(sessionProject(projects, nested), repo);
  git(repo, "worktree", "remove", "--force", inside);
  const later = new Projects(openDb(":memory:"));
  assert.equal(later.place(nested), null, "a folder that doesn't resolve is in no project");
  assert.equal(later.place(inside), null);
  assert.equal(sessionProject(later, nested), repo);
  assert.equal(sessionProject(later, inside), repo);

  // A worktree kept outside the repository: once removed, nothing above it names the repository.
  const outside = join(root, "b", "trees", "one");
  mkdirSync(join(root, "b", "trees"));
  git(repo, "worktree", "add", "-q", "-b", "one", outside);
  assert.equal(sessionProject(projects, outside), repo);
  git(repo, "worktree", "remove", "--force", outside);
  assert.equal(sessionProject(new Projects(openDb(":memory:")), outside), null);

  // A deleted folder under a registered one, and one under a folder that is in no project.
  const registered = dir("b", "notes");
  assert.ok(later.register(registered).ok);
  assert.equal(sessionProject(later, join(registered, "gone", "deeper")), registered);
  assert.equal(sessionProject(later, join(dir("b", "loose"), "gone")), null);

  // The folder that exists decides, even when a project sits above it: a repository nested in a registered folder
  // is its own project, so a folder gone from inside it is shown under that repository, not the folder around it.
  const around = dir("b", "work");
  assert.ok(later.register(around).ok);
  const inner = dir("b", "work", "tool");
  git(inner, "init", "-q");
  assert.equal(sessionProject(later, join(inner, "gone")), inner);
});

test("a path that is not a full path names no project", () => {
  const projects = new Projects(openDb(":memory:"));
  for (const cwd of ["relative\\folder", "C:folder", "\\rooted", ".", "..\\up", "not a path\0"]) assert.equal(sessionProject(projects, cwd), null, cwd);
});

test("a list's answers are kept for a few seconds, dropped when a registration changes, and read without the cache that authorizes", {
  skip: !windows,
}, () => {
  const projects = new Projects(openDb(":memory:"));
  let lookups = 0;
  // Only these two members are handed over: the cached `place`, which messaging's decisions read, is out of reach.
  const reader = {
    placeUncached: (folder: string) => {
      lookups++;
      return projects.placeUncached(folder);
    },
    registered: () => projects.registered(),
  };
  let now = 1_000;
  const shown = new SessionProjects(reader, () => now);
  const folder = dir("d", "notes");
  const rows = [
    { key: "a", cwd: folder },
    { key: "b", cwd: folder },
    { key: "c", cwd: null },
  ];
  const projectsOf = () => shown.of(rows).map((r) => r.project);
  assert.deepEqual(projectsOf(), [null, null, null]);
  assert.equal(lookups, 1, "one lookup for a folder two sessions share, none for a session with no folder");
  assert.deepEqual(projectsOf(), [null, null, null]);
  assert.equal(lookups, 1);
  // Registering the folder shows at the next read, without waiting for the kept answer to age.
  assert.ok(projects.register(folder).ok);
  assert.deepEqual(projectsOf(), [folder, folder, null]);
  assert.equal(lookups, 2);
  now += 9_999;
  projectsOf();
  assert.equal(lookups, 2);
  now += 1;
  projectsOf();
  assert.equal(lookups, 3, "a kept answer is read again after ten seconds");
  assert.ok(projects.unregister(folder));
  assert.deepEqual(projectsOf(), [null, null, null]);
  assert.deepEqual(
    rows,
    [
      { key: "a", cwd: folder },
      { key: "b", cwd: folder },
      { key: "c", cwd: null },
    ],
    "the rows given are left as they were",
  );
});

test("a list longer than the answers kept is still read once, and answers no list uses any more are dropped", () => {
  const asked: string[] = [];
  const reader = {
    placeUncached: (folder: string) => {
      asked.push(folder);
      return { workspace: folder, project: null };
    },
    registered: () => [],
  };
  const shown = new SessionProjects(reader, () => 1_000);
  const rows = Array.from({ length: 2_001 }, (_, i) => ({ cwd: "C:\\made-up\\" + i }));
  shown.of(rows);
  shown.of(rows);
  assert.equal(asked.length, 2_001, "two reads at the same moment ask about each folder once");
  // Another list pushes past what is kept: the answers it doesn't use go, its own stay.
  const other = [{ cwd: "C:\\made-up\\other" }];
  shown.of(other);
  asked.length = 0;
  shown.of(other);
  assert.deepEqual(asked, []);
  shown.of(rows.slice(0, 2));
  assert.deepEqual(asked, [rows[0].cwd, rows[1].cwd], "the long list's answers were given up, not kept without bound");
});

test("the session routes name each session's project, and change nothing about which sessions are listed", { skip: !windows || !hasGit }, async () => {
  const db = openDb(":memory:");
  const projects = new Projects(db);
  const repo = dir("c", "app");
  git(repo, "init", "-q");
  const gone = join(repo, ".worktrees", "removed");
  const loose = dir("c", "loose");
  const add = db.prepare("INSERT INTO sessions (key, agent, session_id, cwd, updated_at) VALUES (?, 'other', ?, ?, ?)");
  add.run("other:in", "in", join(repo, "."), 4);
  add.run("other:gone", "gone", gone, 3);
  add.run("other:loose", "loose", loose, 2);
  add.run("other:none", "none", null, 1);
  const integrations = new Integrations();
  const access = new AgentAccess(db);
  const port = await freePort();
  const base = {
    db,
    engine: new Engine(db, []),
    requests: new Requests(),
    webDir: root,
    dataDir: dir("c", "data"),
    port,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
    integrations,
  };
  const server = startServer({
    ...base,
    messaging: {
      messenger: new Messenger(db, integrations, { projects, access, policy: () => DEFAULT_POLICY }),
      projects,
      access,
      grants: new Grants(),
      bindLimiter: new BindLimiter(),
      tools: new AgentTools(),
      agentKey: () => "unused",
    },
  });
  try {
    await once(server, "listening");
    const url = `http://127.0.0.1:${port}/api/sessions`;
    const list: SessionView[] = await (await fetch(url, wb())).json();
    assert.deepEqual(
      list.map((s) => [s.key, s.project]),
      [
        ["other:in", repo],
        ["other:gone", repo],
        ["other:loose", null],
        ["other:none", null],
      ],
    );
    const one: SessionView = await (await fetch(`${url}/${encodeURIComponent("other:gone")}`, wb())).json();
    assert.equal(one.project, repo);
    assert.equal(one.cwd, gone, "the recorded folder is served as it was");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});
