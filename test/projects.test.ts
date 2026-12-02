// Stage 7, milestone 2: canonical project identity on the real Windows file
// system (case-sensitive folders, junctions, subst drives, 8.3 names, real git
// worktrees, nested repositories, overlapping registrations), directions and
// pair approvals, the session view, and the messaging workbench routes.
// Everything is made in a temporary folder; a subst drive, if one is made, is
// removed again.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { canonicalPath, gitBoundary, Projects, within } from "../src/messaging/projects.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Integrations, type AgentIntegration, type SessionInfo } from "../src/messaging/integration.ts";
import { SessionView } from "../src/messaging/session-view.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-projects-")));
after(() => rmSync(root, { recursive: true, force: true }));
const windows = process.platform === "win32";

function dir(...parts: string[]) {
  const p = join(root, ...parts);
  mkdirSync(p, { recursive: true });
  return p;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
const hasGit = spawnSync("git", ["--version"]).status === 0;

test("canonical paths: one spelling for one folder; relative, drive-relative and missing paths resolve to nothing", { skip: !windows }, () => {
  const real = dir("Real Folder", "Inner");
  const canon = canonicalPath(real)!;
  assert.equal(canon, real);
  // Case (in an ordinary, case-insensitive folder), trailing separators, the \\?\ prefix, . and .. all resolve alike.
  for (const spelling of [real.toUpperCase(), real.toLowerCase(), real + "\\", `\\\\?\\${real}`, join(real, "..", "Inner", ".")]) {
    assert.equal(canonicalPath(spelling), canon, spelling);
  }
  // The drive letter comes back upper case.
  assert.match(canonicalPath(real.replace(/^[A-Z]:/, (d) => d.toLowerCase()))!, /^[A-Z]:/);
  // An 8.3 short name, when the volume has them.
  const short = execSync(`for %I in ("${real}") do @echo %~sI`, { encoding: "utf8" }).trim();
  if (short !== real) assert.equal(canonicalPath(short), canon);
  const rootRelative = real.slice(2); // "\Users\...": relative to the current drive
  for (const bad of ["relative\\path", "C:", "C:relative", rootRelative, join(root, "missing"), "", "C:\\x\0y", 42, null])
    assert.equal(canonicalPath(bad), null, String(bad));
  assert.equal(canonicalPath("c:\\"), "C:\\"); // a drive's root keeps its separator
});

test("canonical paths: a junction and a subst drive resolve to the folder they point at", { skip: !windows }, () => {
  const target = dir("Target");
  const junction = join(root, "Junction");
  symlinkSync(target, junction, "junction");
  assert.equal(canonicalPath(join(junction)), target);
  // subst: only with a free drive letter; removed again whatever happens.
  const used = new Set(execFileSync("cmd", ["/c", "subst"], { encoding: "utf8" }).match(/^[A-Z]:/gm) ?? []);
  const free = [..."QRSTUVWXYZ"].map((l) => `${l}:`).find((d) => !used.has(d) && !existsSync(`${d}\\`));
  if (!free) return;
  execFileSync("cmd", ["/c", "subst", free, target]);
  try {
    assert.equal(canonicalPath(`${free}\\`), target);
    assert.equal(canonicalPath(`${free.toLowerCase()}\\`), target);
  } finally {
    spawnSync("cmd", ["/c", "subst", free, "/d"]);
  }
});

test("canonical paths: in a case-sensitive folder, Foo and foo are two folders and never merge", { skip: !windows }, () => {
  const cs = dir("CaseSensitive");
  const set = spawnSync("fsutil.exe", ["file", "setCaseSensitiveInfo", cs, "enable"], { encoding: "utf8" });
  if (set.status !== 0) return; // not available on this system
  const upper = dir("CaseSensitive", "Foo");
  const lower = dir("CaseSensitive", "foo");
  assert.equal(canonicalPath(upper), upper);
  assert.equal(canonicalPath(lower), lower);
  assert.notEqual(canonicalPath(upper), canonicalPath(lower));
  assert.equal(canonicalPath(join(cs, "FOO")), null, "a spelling that isn't on disk resolves to nothing");
  // As projects: registering Foo doesn't take in foo.
  const projects = new Projects(openDb(":memory:"));
  assert.ok(projects.register(upper).ok);
  assert.equal(projects.place(upper)?.project?.id, upper);
  assert.equal(projects.place(lower)?.project, null);
});

test("containment is by whole components", () => {
  assert.ok(within("C:\\a\\b", "C:\\a"));
  assert.ok(within("C:\\a", "C:\\a"));
  assert.ok(!within("C:\\ab", "C:\\a"));
  assert.ok(within("C:\\a", "C:\\"));
  assert.ok(!within("C:\\a", "C:\\a\\b"));
});

test("placement: overlapping registrations, nested repositories, linked worktrees and submodules each resolve by the deepest boundary", {
  skip: !windows || !hasGit,
}, () => {
  const projects = new Projects(openDb(":memory:"));
  // Overlapping registered folders: the deepest one containing the folder wins.
  const outer = dir("work");
  const inner = dir("work", "team");
  const deep = dir("work", "team", "notes", "today");
  assert.ok(projects.register(outer).ok && projects.register(inner).ok);
  assert.deepEqual(projects.place(deep), { workspace: deep, project: { id: inner, kind: "folder" } });
  assert.equal(projects.place(dir("work", "other"))?.project?.id, outer);
  assert.equal(projects.place(dir("elsewhere"))?.project, null, "outside every boundary: no project");

  // A repository inside a registered folder: the repository is deeper, so it's its own project.
  const repo = dir("work", "app");
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
  assert.deepEqual(projects.place(dir("work", "app", "src")), { workspace: join(repo, "src"), project: { id: repo, kind: "git" } });
  // A registered folder inside a repository: the registration is deeper and wins.
  const docs = dir("work", "app", "docs");
  assert.ok(projects.register(docs).ok);
  assert.equal(projects.place(join(docs))?.project?.id, docs);
  assert.equal(projects.place(join(docs))?.project?.kind, "folder");
  // The same depth: the registered folder (the user's explicit choice).
  const sameDepth = dir("work", "lib");
  git(sameDepth, "init", "-q");
  assert.ok(projects.register(sameDepth).ok);
  assert.deepEqual(projects.place(sameDepth)?.project, { id: sameDepth, kind: "folder" });

  // A repository nested in another: the inner one.
  const nested = dir("work", "app", "vendor", "dep");
  git(nested, "init", "-q");
  assert.equal(projects.place(dir("work", "app", "vendor", "dep", "x"))?.project?.id, nested);

  // A linked worktree, even inside the main repository: the main repository's project, its own workspace.
  const linked = join(repo, ".worktrees", "feature");
  git(repo, "worktree", "add", "-q", "-b", "feature", linked);
  assert.deepEqual(gitBoundary(join(linked)), { worktree: linked, project: repo });
  assert.deepEqual(projects.place(join(linked)), { workspace: linked, project: { id: repo, kind: "git" } });
  // One outside it, reached through a different spelling.
  const away = join(root, "away-tree");
  git(repo, "worktree", "add", "-q", "-b", "away", away);
  assert.deepEqual(projects.place(away.toUpperCase()), { workspace: away, project: { id: repo, kind: "git" } });

  // A submodule's .git file has no commondir: its own repository.
  const sub = dir("work", "app", "modules", "sub");
  const subGitDir = dir("work", "app", ".git", "modules", "sub");
  writeFileSync(join(sub, ".git"), `gitdir: ${subGitDir}\n`);
  assert.equal(projects.place(sub)?.project?.id, sub);
  // A broken .git file names nothing: the boundary above it counts.
  const broken = dir("work", "app", "broken");
  writeFileSync(join(broken, ".git"), "not a git file");
  assert.equal(projects.place(broken)?.project?.id, repo);
});

test("placement: a registration that no longer resolves matches nothing; registering needs an existing folder", { skip: !windows }, () => {
  const db = openDb(":memory:");
  const projects = new Projects(db);
  const gone = dir("gone");
  assert.ok(projects.register(gone).ok);
  const child = dir("gone", "child");
  assert.equal(projects.place(child)?.project?.id, gone);
  rmSync(gone, { recursive: true });
  assert.equal(new Projects(db).place(child), null, "the folder itself no longer resolves");
  assert.equal(projects.register(join(root, "never-there")).ok, false);
  assert.equal(projects.register("relative").ok, false);
  const file = join(root, "a-file.txt");
  writeFileSync(file, "x");
  assert.equal(projects.register(file).ok, false);
  // Registered by its canonical path, however it was spelled.
  const spelled = dir("Spelled");
  const r = projects.register(spelled.toUpperCase() + "\\");
  assert.ok(r.ok && r.root === spelled);
  // Removed by any spelling that resolves to it, or by its root once the folder is gone.
  assert.ok(projects.unregister(spelled.toLowerCase()));
  assert.ok(!projects.registered().some((x) => x.root === spelled));
  assert.ok(projects.unregister(gone), "a deleted folder's registration, by its root");
});

test("directions and pairs: same project reaches itself; a direction is one-way; a nested project inherits nothing; a pair approval grants no project access", () => {
  const projects = new Projects(openDb(":memory:"));
  const P = { id: "C:\\work", kind: "folder" as const };
  const N = { id: "C:\\work\\app", kind: "git" as const }; // nested in P, its own project
  const Q = { id: "C:\\other", kind: "folder" as const };
  assert.ok(projects.reaches(P, P));
  assert.ok(!projects.reaches(P, Q));
  assert.ok(!projects.reaches(null, P) && !projects.reaches(P, null) && !projects.reaches(null, null), "no project, no automatic peers");
  assert.ok(projects.allow(P.id, Q.id));
  assert.ok(projects.reaches(P, Q));
  assert.ok(!projects.reaches(Q, P), "one-way");
  assert.ok(!projects.reaches(N, Q), "a nested project doesn't inherit its parent's direction");
  assert.ok(!projects.reaches(P, N) && !projects.reaches(N, P), "parent and nested project are separate");
  assert.equal(projects.allow(P.id, P.id), false);
  assert.deepEqual(
    projects.directions().map((d) => [d.from, d.to, d.replies]),
    [[P.id, Q.id, true]],
  );
  projects.allow(P.id, Q.id, false);
  assert.equal(projects.directions()[0].replies, false);
  assert.ok(projects.removeDirection(P.id, Q.id));
  assert.ok(!projects.reaches(P, Q), "removed: the next check refuses");
  // Pairs are unordered and separate from project authorization.
  assert.ok(projects.approvePair("codex:b", "claude:a"));
  assert.ok(projects.pairApproved("claude:a", "codex:b"));
  assert.deepEqual(
    projects.pairs().map((p) => [p.a, p.b]),
    [["claude:a", "codex:b"]],
  );
  assert.equal(projects.approvePair("claude:a", "claude:a"), false);
  assert.equal(projects.approvePair("bad", "claude:a"), false);
  assert.ok(projects.revokePair("claude:a", "codex:b"));
  assert.ok(!projects.pairApproved("codex:b", "claude:a"));
});

test("session view: only eligible, unrevoked sessions in reachable projects; the caller itself; changes apply at the next call", {
  skip: !windows,
}, async () => {
  const db = openDb(":memory:");
  const projects = new Projects(db);
  const access = new AgentAccess(db);
  const A = dir("view", "A");
  const B = dir("view", "B");
  const home = dir("view", "home");
  projects.register(A);
  projects.register(B);
  const listed: SessionInfo[] = [
    { agent: "gamma", sessionId: "me", title: null, workspace: A },
    { agent: "gamma", sessionId: "peer", title: null, workspace: A.toLowerCase() }, // another spelling of A
    { agent: "gamma", sessionId: "far", title: null, workspace: B },
    { agent: "gamma", sessionId: "loose", title: null, workspace: home }, // no project
    { agent: "delta", sessionId: "spoof", title: null, workspace: A }, // listed by the wrong source
  ];
  // The source lists only what it finds eligible; a hidden session never appears in it.
  const gamma: AgentIntegration = {
    id: "gamma",
    sessions: { eligibility: () => ({ ok: false, reason: "unused" }), list: () => listed },
  };
  const view = new SessionView(new Integrations().register(gamma), projects, access);
  const caller: AgentSessionPrincipal = { kind: "agent-session", agent: "gamma", sessionId: "me", workspace: A, evidence: [], trust: "routing" };
  const ids = async () => (await view.visibleTo(caller)).map((s) => `${s.sessionId}${s.self ? "*" : ""}`).sort();
  assert.deepEqual(await ids(), ["me*", "peer"]);
  projects.allow(A, B);
  assert.deepEqual(await ids(), ["far", "me*", "peer"]);
  access.revoke({ kind: "session", agent: "gamma", sessionId: "peer" });
  assert.deepEqual(await ids(), ["far", "me*"], "a revoked session isn't shown");
  projects.removeDirection(A, B);
  assert.deepEqual(await ids(), ["me*"], "a removed direction applies at once");
  const seen = await view.visibleTo(caller);
  assert.equal(seen[0].project?.id, A);
});
