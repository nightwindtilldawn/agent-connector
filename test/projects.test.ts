import { migrate, MIGRATIONS, SCHEMA_VERSION } from "../src/migrations.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { renameSync } from "node:fs";
// Stage 7, milestone 2: canonical project identity on the real Windows file
// system (case-sensitive folders, junctions, subst drives, 8.3 names, real git
// worktrees, nested repositories, overlapping registrations), directions and
// pair approvals, the session view, and the messaging workbench routes.
// Everything is made in a temporary folder; a subst drive, if one is made, is
// removed again.
import { after, before, test } from "node:test";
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
import { askAboutTempDrive } from "./temp-drive.ts";

before(askAboutTempDrive);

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
test("consent: real linked trees, changed kind, nested boundaries and two independent identity replacements", { skip: !windows || !hasGit }, () => {
  const d = openDb(":memory:"),
    p = new Projects(d),
    c = p.consents;
  const repo = dir("consent-git"),
    linked = join(root, "consent-linked");
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
  git(repo, "worktree", "add", "-q", "-b", "linked", linked);
  const add = () => assert.ok(c.add(c.preview(repo)!.confirmation));
  add();
  assert.ok(c.match(linked, repo));
  p.register(repo);
  assert.equal(c.match(linked, linked), null);
  p.unregister(repo);
  const nested = dir("consent-git", "nested");
  assert.ok(p.place(nested)?.project?.id === repo);
  git(nested, "init", "-q");
  assert.equal(c.match(nested, repo), null);
  renameSync(join(nested, ".git"), join(nested, "old"));
  assert.ok(c.match(nested, repo));
  const meta = join(repo, ".git");
  renameSync(meta, join(repo, "original"));
  git(repo, "init", "-q");
  assert.equal(c.match(repo, repo), null);
  assert.equal(c.list().length, 0);
  add();
  const old = join(root, "old-consent-git");
  renameSync(repo, old);
  mkdirSync(repo);
  renameSync(join(old, ".git"), meta);
  assert.equal(c.match(repo, repo), null);
  assert.equal(c.list().length, 0);
  assert.equal(new AuditLog(d).recent().filter((e) => e.reason?.includes("replacement")).length, 2);
});
test("consent: temporary identity loss, recovery, stale preview, nested registration and offline removal", () => {
  const d = openDb(":memory:");
  let identity: string | null = null;
  const p = new Projects(d, { directoryId: () => identity }),
    c = p.consents;
  const a = dir("consent-folder"),
    b = dir("consent-folder", "inner");
  p.register(a, 1);
  assert.equal(c.preview(a), null);
  identity = "9007199254740992";
  const old = c.preview(a)!;
  identity = "9007199254740993";
  assert.equal(c.add(old.confirmation), false);
  assert.ok(c.add(c.preview(a)!.confirmation));
  const first = c.list()[0];
  p.register(b);
  assert.equal(c.match(a, b), null);
  p.unregister(b);
  assert.ok(c.match(a, b));
  identity = null;
  assert.equal(c.match(a, b), null);
  assert.deepEqual(c.list(), [first]);
  identity = "9007199254740993";
  assert.ok(c.match(a, b));
  p.unregister(a);
  p.register(a, 1);
  assert.equal(c.match(a, b), null);
  assert.ok(c.add(c.preview(a)!.confirmation));
  assert.equal(c.remove(first.revision), false);
  identity = null;
  assert.ok(c.remove(c.list()[0].revision));
});
test("consent: upgrades from 25 and 26 preserve pair approvals and opposite holds, start empty and persist ask-again", () => {
  for (const version of [25, 26]) {
    const path = join(root, "contact-" + version + ".db");
    let db = openDb(
      path,
      MIGRATIONS.filter((m) => m.version <= version),
    );
    db.exec("INSERT INTO agent_pair_approvals VALUES('a:1','b:2',1)");
    const insert = db.prepare(
      "INSERT INTO agent_messages(id,schema,exchange_id,idempotency_key,grant_session,from_principal,from_agent,from_session,to_agent,to_session,state,created_at,updated_at) VALUES(?,'agent-message/1','e',?,'s','{}',?,'1',?,'1','held',1,1)",
    );
    insert.run("m-1", "k1", "a", "b");
    insert.run("m-2", "k2", "b", "a");
    db.close();
    db = openDb(path);
    const p = new Projects(db);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, SCHEMA_VERSION);
    assert.equal(db.prepare("SELECT count(*) AS n FROM agent_messages WHERE contact_interval='m-1'").get()?.n, 2);
    assert.deepEqual(p.consents.list(), []);
    assert.ok(p.pairApproved("a:1", "b:2"));
    p.revokePair("x:1", "y:2");
    const manual = p.manualRevision("y:2", "x:1");
    assert.ok(manual);
    db.close();
    db = openDb(path);
    const restored = new Projects(db);
    assert.equal(restored.manualRevision("x:1", "y:2"), manual);
    assert.equal(restored.pairs().length, 1);
    assert.equal(restored.pairApproved("y:2", "x:1"), false);
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    db.close();
  }
});

test("consent: the 25 → 26 → 27 upgrade preserves history and question receipts across snapshot recovery", () => {
  const through = (version: number) => MIGRATIONS.filter((m) => m.version <= version);
  const db = openDb(":memory:", through(25));
  const snapshot = join(root, "before-consent.db");
  const history = (d: typeof db) =>
    ["work_tasks", "work_task_history", "audit_log", "billing_policy", "codex_question_receipts"].map((name) =>
      d.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all(),
    );
  const schema = (d: typeof db) => d.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
  try {
    db.exec(`
      INSERT INTO work_tasks VALUES ('task','synthetic','{"title":"Current"}',2,1,2);
      INSERT INTO work_task_history VALUES ('task',1,1,'synthetic','{"title":"Previous"}');
      UPDATE billing_policy SET revision=3 WHERE provider='';
    `);
    new AuditLog(db).record({ kind: "user" }, "approve-pair", "a:1 b:2", "approved");
    assert.deepEqual(migrate(db, through(26)), [26]);
    db.exec(`INSERT INTO codex_question_receipts VALUES ('thread','call','request',3,4,'{"state":"queued"}')`);
    const before = history(db);
    db.prepare("VACUUM INTO ?").run(snapshot);
    const change = MIGRATIONS.find((m) => m.version === 27)!;
    assert.throws(
      () =>
        migrate(db, [
          {
            ...change,
            up(d) {
              change.up(d);
              throw new Error("test interruption");
            },
          },
        ]),
      /test interruption/,
    );
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 26);
    assert.deepEqual(history(db), before);
    assert.deepEqual(migrate(db, through(27)), [27]);
    assert.throws(() => migrate(db, through(26)), /newer than this Agent Connector/);
    assert.deepEqual(history(db), before);
    const restored = openDb(snapshot, through(26));
    const fresh = openDb(":memory:", through(27));
    try {
      assert.deepEqual(history(restored), before);
      assert.deepEqual(migrate(restored, through(27)), [27]);
      assert.deepEqual(migrate(restored, through(27)), []);
      assert.deepEqual(history(restored), before);
      assert.deepEqual(schema(restored), schema(fresh));
      assert.deepEqual(schema(db), schema(fresh));
      assert.equal(restored.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
      assert.deepEqual(restored.prepare("PRAGMA foreign_key_check").all(), []);
      assert.deepEqual(new Projects(restored).consents.list(), []);
    } finally {
      restored.close();
      fresh.close();
    }
  } finally {
    db.close();
  }
});
