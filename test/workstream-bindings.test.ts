// Workbench workstreams, increment W2 (docs/workbench-workstreams-and-board-transition.md): verified checkout
// bindings and the automatic placements made through them. Everything here is synthetic: temporary ledgers,
// repositories and worktrees made with git in a temporary folder, and made-up sessions. No agent runs, and nothing
// of this machine's own work is read.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, test } from "node:test";
import type { Agent } from "../src/agents/types.ts";
import { type Db, openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { directoryId } from "../src/messaging/project-consent.ts";
import { Projects } from "../src/messaging/projects.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { type Checkout, type Checkouts, checkouts } from "../src/workstream-checkouts.ts";
import { sessionStanding, WorkstreamError, Workstreams } from "../src/workstreams.ts";
import { askAboutTempDrive } from "./temp-drive.ts";

before(askAboutTempDrive);

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-bindings-")));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
/** The engine places folders on Windows only, and these checkouts are made with git itself. */
const real = { skip: process.platform !== "win32" || spawnSync("git", ["--version"]).status !== 0 };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OWN = [
  "workstream_revision",
  "workstreams",
  "workstream_task_placements",
  "workstream_session_choices",
  "workstream_bindings",
  "workstream_session_matches",
  "workstream_sightings",
];
const TABLES = "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name";
const SESSION = "INSERT INTO sessions(key, agent, session_id, cwd, started_at, updated_at, parent, classified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
const HOUR = 3_600_000;
/** The actions written only as the confirmation of a preview, and a fingerprint of the right form that no preview answered. */
const CONFIRMED = ["bind", "rebind"];
const NO_PREVIEW = "0".repeat(64);

let made = 0;
/** A repository of its own, with one commit: a main checkout. */
function repository(): string {
  const dir = join(root, `repo-${++made}`);
  mkdirSync(dir);
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "first");
  return dir;
}

/** A linked worktree of `repo`, beside it. With a name, one made at that path again. */
function worktree(repo: string, name = `tree-${++made}`): string {
  const dir = join(root, name);
  git(repo, "worktree", "add", "-q", "-b", `branch-${++made}`, dir);
  return dir;
}

/** Runs `check` with `file` holding `text` instead (or gone, for null), then puts the original back. */
function replaced(file: string, text: string | null, check: () => void) {
  renameSync(file, `${file}.kept`);
  if (text !== null) writeFileSync(file, text);
  try {
    check();
  } finally {
    rmSync(file, { force: true });
    renameSync(`${file}.kept`, file);
  }
}

/** The code of the refusal an action gets. Fails when it is applied. */
function refusal(streams: { apply(action: unknown): unknown }, action: unknown): string {
  try {
    streams.apply(action);
  } catch (error) {
    if (error instanceof WorkstreamError) return error.code;
    throw error;
  }
  return assert.fail("the action was not refused");
}

/** Every row outside the organization's own tables and the audit log, which records each act. */
function everythingElse(db: Db): string {
  const tables = db.prepare(TABLES).all() as Array<{ name: string }>;
  const others = tables.filter(({ name }) => !name.startsWith("workstream") && name !== "audit_log");
  return JSON.stringify(others.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all()]));
}

function setup(file = ":memory:") {
  const db = openDb(file);
  const projects = new Projects(db);
  /**
   * `identity` off: no folder has an identity. `verifying` runs once, as the next checkout is verified. `ahead`: how
   * far the organization's clock is past this machine's.
   */
  const state: { changes: number; identity: boolean; ahead: number; verifying?: () => void } = { changes: 0, identity: true, ahead: 0 };
  /** The keys of the sessions recorded since the engine last looked, as the engine names those it has just read. */
  const read: string[] = [];
  const verifier = checkouts({ projects, identify: (path) => (state.identity ? directoryId(path, !db.isTransaction) : null) });
  const deps = {
    projects,
    sessions: sessionStanding(db, ledgerOwners(db, [{ id: "codex", reportsOwnership: true }])),
    checkouts: {
      ...verifier,
      verify(folder) {
        const hook = state.verifying;
        state.verifying = undefined;
        hook?.();
        return verifier.verify(folder);
      },
    } satisfies Checkouts,
    onChange: () => {
      state.changes++;
    },
    clock: () => Date.now() + state.ahead,
  };
  const streams = new Workstreams(db, deps);
  const revision = () => streams.snapshot().revision;
  const count = (table: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
  const stored = () => JSON.stringify([state.changes, count("audit_log"), ...OWN.map((name) => db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all())]);
  /**
   * Applies an action against the revision the ledger is at now. A bind or a rebind given neither `preview` nor a
   * `fingerprint` is made as the owner makes one: previewed, then written with the fingerprint the preview answered.
   */
  const act = (action: string, fields: Record<string, unknown> = {}) => {
    const confirms = CONFIRMED.includes(action) && !("preview" in fields) && !("fingerprint" in fields);
    const fingerprint = confirms ? streams.apply({ action, expectedRevision: revision(), ...fields, preview: true }).fingerprint : undefined;
    return streams.apply({ action, expectedRevision: revision(), ...fields, ...(confirms && { fingerprint }) });
  };
  /**
   * The code an action is refused with, against the ledger's revision unless one is given. It writes and announces
   * nothing. A bind or a rebind is refused for what it asks before its fingerprint is compared, so one given none
   * here names a fingerprint no preview answered.
   */
  const refuse = (action: string, fields: Record<string, unknown> = {}, expectedRevision = revision()) => {
    const before = stored();
    const asked = CONFIRMED.includes(action) && !("preview" in fields) ? { fingerprint: NO_PREVIEW, ...fields } : fields;
    const code = refusal(streams, { action, expectedRevision, ...asked });
    assert.equal(stored(), before, `${action}: a refusal writes nothing`);
    return code;
  };
  const create = (project: string | null, name: string) => act("create", { project, name }).workstream as string;
  const bind = (workstream: string, path: string) => act("bind", { workstream, path }).binding as string;
  /** A session as the engine records one: its folder, and when it began. By default it begins after every checkout here. */
  const session = (key: string, cwd: string, startedAt = Date.now() + HOUR, parent: string | null = null, classified = 1) => {
    const at = key.indexOf(":");
    db.prepare(SESSION).run(key, key.slice(0, at), key.slice(at + 1), cwd, startedAt, startedAt, parent, classified);
    read.push(key);
  };
  /** The engine's look after a pass: at the sessions recorded since its last one, by their keys. */
  const look = () => streams.observe(read.splice(0));
  const matches = () => streams.snapshot().matches.map((m) => [m.session, m.workstream, m.binding, m.generation, m.applies]);
  /** A binding as it is now: its newest generation. */
  const bindingNow = (id: string) => {
    const b = streams.snapshot().bindings.findLast((g) => g.id === id);
    return b && [b.workstream, b.generation, b.state, b.reason];
  };
  return { db, deps, state, streams, revision, count, stored, act, refuse, create, bind, session, look, matches, bindingNow, done: () => db.close() };
}

/** The one path and project of the synthetic checkouts below. */
const AT = "C:\\synthetic\\alpha";
/** Two synthetic checkouts of it: the second one was made before the first. */
const FIRST: Checkout = { root: AT, project: AT, since: 2000, identity: "first" };
const OLDER: Checkout = { root: AT, project: AT, since: 1000, identity: "older" };

/**
 * An organization over a synthetic file system: `state.standing` is the checkout that stands at AT, and `state.now`
 * the time. Workstreams Alpha and Beta are in its project. `restart` makes the store again over the same ledger.
 */
function synthetic() {
  const db = openDb(":memory:");
  const state: { standing: Checkout | null; now: number; changes: number } = { standing: FIRST, now: 10_000, changes: 0 };
  const open = () =>
    new Workstreams(db, {
      projects: { contactProject: (folder) => (folder === AT ? { id: AT, kind: "git" } : null) },
      sessions: sessionStanding(db, ledgerOwners(db, [])),
      checkouts: { verify: (folder) => (folder === AT ? state.standing : null), inside: (folder, roots) => roots.includes(folder) },
      onChange: () => {
        state.changes++;
      },
      clock: () => state.now,
    });
  let streams = open();
  /** One request, exactly as given, against the revision the ledger is at now. */
  const ask = (fields: Record<string, unknown>) => streams.apply({ expectedRevision: streams.snapshot().revision, ...fields });
  const act = (action: string, fields: Record<string, unknown>) => {
    const asked = { action, expectedRevision: streams.snapshot().revision, ...fields };
    if (!CONFIRMED.includes(action)) return streams.apply(asked);
    const shown = streams.apply({ ...asked, preview: true });
    const done = streams.apply({ ...asked, fingerprint: shown.fingerprint });
    assert.deepEqual(done.placed, shown.placed, "a write places what its preview showed");
    return done;
  };
  const create = (name: string) => act("create", { project: AT, name }).workstream as string;
  const [a, b] = [create("Alpha"), create("Beta")];
  return {
    db,
    state,
    a,
    b,
    ask,
    act,
    /** What the ledger keeps of AT from before its first binding: the first checkout seen, and whether another was. */
    sighting: () =>
      db
        .prepare("SELECT identity, changed FROM workstream_sightings")
        .all()
        .map((r) => [r.identity, r.changed]),
    /** What any write or announcement would change. */
    stored: () => JSON.stringify([state.changes, ...["audit_log", ...OWN].map((name) => db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all())]),
    bind: (workstream: string) => act("bind", { workstream, path: AT }),
    session: (id: string, startedAt: number) => {
      db.prepare(SESSION).run(`claude:${id}`, "claude", id, AT, startedAt, startedAt, null, 1);
    },
    look: (...ids: string[]) => streams.observe(ids.map((id) => `claude:${id}`)),
    restart: () => {
      streams = open();
    },
    matches: () => streams.snapshot().matches.map((m) => [m.session, m.workstream, m.binding, m.generation, m.applies]),
    bindingNow: (id: unknown) => {
      const now = streams.snapshot().bindings.findLast((g) => g.id === id);
      return now && [now.workstream, now.generation, now.state, now.reason];
    },
  };
}

// ---- the ledger ----

test("migration 29 follows 28: a ledger at 28 upgrades with its organization as it was, and an interrupted upgrade changes nothing", () => {
  const through = (version: number) => MIGRATIONS.filter((m) => m.version <= version);
  const versions = MIGRATIONS.map((m) => m.version);
  assert.equal(versions[versions.indexOf(29) - 1], 28);
  const adds = MIGRATIONS.find((m) => m.version === 29)!;
  const interrupted = {
    ...adds,
    up(db: Db) {
      adds.up(db);
      throw new Error("test interruption");
    },
  };
  const schema = (db: Db) => db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  const earlier = ["sessions", "audit_log", ...OWN.slice(0, 4)];
  const kept = (db: Db) => JSON.stringify(earlier.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()]));
  const fresh = openDb(":memory:", through(29));
  const db = openDb(":memory:", through(28));
  try {
    // An organization as W1 stored it: a workstream, and the owner's choice for a session, at revision 2.
    db.exec(`
      INSERT INTO sessions(key, agent, session_id, updated_at) VALUES ('claude:one', 'claude', 'one', 1);
      INSERT INTO workstreams(id, project, name, position, state, revision, created_at, updated_at) VALUES ('w-1', '', 'Before', 1, 'active', 1, 1, 1);
      UPDATE workstream_revision SET revision = 1;
      INSERT INTO workstream_session_choices(session, target, workstream, revision, at) VALUES ('claude:one', 'workstream', 'w-1', 2, 2);
      UPDATE workstream_revision SET revision = 2;
    `);
    const before = kept(db);
    assert.throws(() => migrate(db, [interrupted]), /test interruption/);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 28);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE sql LIKE '%workstream_bindings%'").get()?.n, 0);
    assert.deepEqual(migrate(db, through(29)), [29]);
    assert.deepEqual(migrate(db, through(29)), []);
    assert.throws(() => migrate(db, through(28)), /newer than this Agent Connector/);
    assert.equal(kept(db), before);
    assert.deepEqual(schema(db), schema(fresh));
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    // The upgraded ledger reads as it did, with nothing bound, matched or suggested, and is changed as before.
    const streams = new Workstreams(db, { projects: { contactProject: () => null }, sessions: () => "top" });
    const now = streams.snapshot();
    assert.deepEqual([now.revision, now.workstreams.length, now.sessions.length], [2, 1, 1]);
    assert.deepEqual([now.bindings, now.matches, now.suggestions], [[], [], []]);
    assert.equal(streams.apply({ action: "archive", workstream: "w-1", expectedRevision: 2 }).changed, true);
  } finally {
    db.close();
    fresh.close();
  }
});

test("storage keeps what no code path may skip: generations in order, one active binding for a checkout, and matches as history", () => {
  const db = openDb(":memory:");
  try {
    db.exec(`
      INSERT INTO workstreams(id, project, name, position, state, revision, created_at, updated_at)
      VALUES ('a', 'P', 'A', 1, 'active', 0, 1, 1), ('b', 'P', 'B', 2, 'active', 0, 1, 1), ('q', 'Q', 'Q', 1, 'active', 0, 1, 1);
    `);
    const insert = db.prepare(`
      INSERT INTO workstream_bindings(id, generation, workstream, project, root, identity, since, state, revision, bound_revision, bound_at)
      VALUES (?, ?, ?, 'P', ?, 'identity', 1, 'active', 1, (SELECT count(*) + 1 FROM workstream_bindings), 1)`);
    const bind = (id: string, generation: number, workstream: string, checkout: string) => () => insert.run(id, generation, workstream, checkout);
    const sql = (text: string) => () => db.exec(text);
    bind("x", 1, "a", "R")();
    // One active binding for a checkout. A binding starts at its first generation, in a workstream of its own
    // project, and has one generation at a time.
    assert.throws(bind("y", 1, "b", "R"), /UNIQUE/);
    assert.throws(bind("y", 2, "a", "S"), /next generation/);
    assert.throws(bind("y", 1, "q", "S"), /own project/);
    assert.throws(bind("y", 1, "missing", "S"), /own project/);
    assert.throws(bind("x", 2, "a", "S"), /UNIQUE/);
    assert.throws(sql("UPDATE workstream_bindings SET workstream = 'b'"), /never change/);
    assert.throws(sql("UPDATE workstream_bindings SET identity = 'another', since = 2"), /never change/);
    assert.throws(sql("DELETE FROM workstream_bindings"), /never deleted/);

    // A match is made through an active generation into its own workstream, never over the owner's choice, and kept.
    const match = "INSERT INTO workstream_session_matches(session, binding, generation, workstream, project, revision, at)";
    assert.throws(sql(`${match} VALUES ('claude:one', 'x', 1, 'b', 'P', 1, 1)`), /active binding/);
    assert.throws(sql(`${match} VALUES ('claude:one', 'x', 2, 'a', 'P', 1, 1)`), /active binding/);
    db.exec("INSERT INTO workstream_session_choices(session, target, revision, at) VALUES ('claude:chosen', 'unassigned', 1, 1)");
    assert.throws(sql(`${match} VALUES ('claude:chosen', 'x', 1, 'a', 'P', 1, 1)`), /owner's choice/);
    db.exec(`${match} VALUES ('claude:one', 'x', 1, 'a', 'P', 1, 1)`);
    assert.throws(sql(`${match} VALUES ('claude:one', 'x', 1, 'a', 'P', 2, 2)`), /UNIQUE/);
    assert.throws(sql("UPDATE workstream_session_matches SET workstream = 'b'"), /never changes/);
    assert.throws(sql("DELETE FROM workstream_session_matches"), /is kept/);

    // Archiving a workstream suspends its bindings in storage. An archived workstream's binding is never active.
    db.exec("UPDATE workstreams SET state = 'archived', archived_at = 2, revision = 2 WHERE id = 'a'");
    const suspended = db.prepare("SELECT state, reason, revision FROM workstream_bindings").get();
    assert.deepEqual({ ...suspended }, { state: "inactive", reason: "archived", revision: 2 });
    assert.throws(sql("UPDATE workstream_bindings SET state = 'active', reason = NULL"), /only an active workstream/);
    assert.throws(sql(`${match} VALUES ('claude:two', 'x', 1, 'a', 'P', 1, 1)`), /active binding/);
    // A retired generation stays retired, and the match made through it is still there.
    db.exec("UPDATE workstream_bindings SET state = 'retired', reason = NULL, ended_at = 3");
    assert.throws(sql("UPDATE workstream_bindings SET revision = 9"), /stays retired/);
    assert.throws(sql("UPDATE workstream_bindings SET bound_revision = 9"), /never change|stays retired/);
    // It takes one thing more, once, and for good: that another checkout was seen at its root.
    assert.throws(sql("UPDATE workstream_bindings SET reason = 'missing'"), /stays retired/);
    assert.throws(sql("UPDATE workstream_bindings SET reason = 'changed', ended_at = 4"), /stays retired/);
    db.exec("UPDATE workstream_bindings SET reason = 'changed', revision = 3");
    assert.throws(sql("UPDATE workstream_bindings SET reason = NULL"), /stays retired/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM workstream_session_matches").get()?.n, 1);

    // A root never bound keeps the first checkout seen there, and takes only that another was, for good.
    db.exec("INSERT INTO workstream_sightings(root, identity, changed) VALUES ('S', 'identity', 0)");
    assert.throws(sql("UPDATE workstream_sightings SET identity = 'another'"), /for good/);
    assert.throws(sql("UPDATE workstream_sightings SET changed = 2"), /CHECK/);
    db.exec("UPDATE workstream_sightings SET changed = 1");
    assert.throws(sql("UPDATE workstream_sightings SET changed = 0"), /for good/);
    assert.throws(sql("DELETE FROM workstream_sightings"), /is kept/);
  } finally {
    db.close();
  }
});

test("an engine that can't verify checkouts binds, matches and suggests nothing", () => {
  const db = openDb(":memory:");
  try {
    const streams = new Workstreams(db, { projects: { contactProject: () => null }, sessions: () => "top" });
    const workstream = streams.apply({ action: "create", project: null, name: "Alpha", expectedRevision: 0 }).workstream;
    for (const how of [{ preview: true }, { fingerprint: NO_PREVIEW }])
      assert.equal(refusal(streams, { action: "bind", workstream, path: "C:\\work\\alpha", expectedRevision: 1, ...how }), "unsupported");
    assert.equal(streams.observe("all"), false);
    assert.equal(streams.snapshot().revision, 1);
  } finally {
    db.close();
  }
});

// ---- verification ----

test("a checkout is verified only when its folder, its .git, its repository and their identities all agree", real, () => {
  const db = openDb(":memory:");
  const projects = new Projects(db);
  let available = true;
  // Each folder is identified alone. Anything more given to `identify` (a map's index, read as directoryId's second
  // argument, would switch a volume's qualification off for the first folder only) is counted here.
  let more = 0;
  const identify = (path: string, ...others: unknown[]) => {
    more += others.length;
    return available ? directoryId(path) : null;
  };
  const { verify, inside } = checkouts({ projects, identify });
  try {
    const repo = repository();
    const tree = worktree(repo);
    const other = worktree(repo);
    const inner = join(tree, "src", "deep");
    mkdirSync(inner, { recursive: true });
    const main = verify(repo);
    const linked = verify(tree);
    assert.deepEqual([main?.root, main?.project, linked?.root, linked?.project], [repo, repo, tree, repo]);
    assert.notEqual(main?.identity, linked?.identity);
    assert.notEqual(verify(other)?.identity, linked?.identity);
    // A folder inside a checkout, however it is spelled, is in that checkout: the same one, read again.
    assert.deepEqual(verify(inner.toUpperCase()), linked);
    assert.deepEqual(verify(`${repo}\\`), main);
    assert.deepEqual([inside(inner, [tree]), inside(inner, [repo]), inside(join(tree, "gone"), [tree])], [true, false, false]);

    // No fallback to a folder that survives: one that is gone is in no checkout, though the folder above it is.
    assert.equal(verify(join(tree, "src", "removed")), null);
    // A registered folder inside the checkout is its own project: not this checkout, until it is unregistered.
    const docs = join(tree, "docs");
    mkdirSync(docs);
    assert.ok(projects.register(docs).ok);
    assert.equal(verify(docs), null);
    assert.deepEqual(verify(inner), linked);
    projects.unregister(docs);
    assert.deepEqual(verify(docs), linked);
    // A repository nested in the checkout is its own checkout, in its own project.
    const nested = join(tree, "vendor");
    mkdirSync(nested);
    git(nested, "init", "-q");
    assert.deepEqual([verify(nested)?.root, verify(nested)?.project], [nested, nested]);
    // A .git that names nothing is never read past, to the checkout around it. Nor is a submodule one of its own.
    const broken = join(tree, "broken");
    mkdirSync(broken);
    writeFileSync(join(broken, ".git"), "not a git file");
    assert.equal(verify(broken), null);
    const sub = join(tree, "sub");
    const subGit = join(root, `separate-${++made}`);
    for (const dir of [sub, subGit]) mkdirSync(dir);
    writeFileSync(join(sub, ".git"), `gitdir: ${subGit}\n`);
    assert.equal(verify(sub), null);

    // The linkage, each way. Anything missing, ambiguous or pointing elsewhere: not verified.
    const admin = join(repo, ".git", "worktrees", basename(tree));
    const unverified = () => assert.equal(verify(inner), null);
    replaced(join(admin, "gitdir"), `${join(other, ".git")}\n`, unverified);
    replaced(join(admin, "gitdir"), `${join(tree, ".git")}\n${join(other, ".git")}\n`, unverified);
    replaced(join(admin, "gitdir"), null, unverified);
    replaced(join(tree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", basename(other))}\n`, unverified);
    replaced(join(tree, ".git"), `gitdir: ${admin}\ngitdir: ${admin}\n`, unverified);
    replaced(join(admin, "commondir"), `${join(repository(), ".git")}\n`, unverified);
    replaced(join(admin, "commondir"), null, unverified);
    replaced(join(admin, "HEAD"), null, unverified);
    // A folder with no identity now is not verified, whatever else agrees.
    available = false;
    unverified();
    assert.equal(verify(repo), null);
    available = true;
    // Put back as it was, it is the same checkout as before.
    assert.deepEqual(verify(inner), linked);

    // Moved, nothing stands at its old path, and at the new one it is another checkout.
    const away = join(root, `moved-${++made}`);
    const before = verify(other);
    git(repo, "worktree", "move", other, away);
    assert.equal(verify(other), null);
    assert.equal(verify(away)?.root, away);
    assert.notEqual(verify(away)?.identity, before?.identity);
    // Removed and made again at the same path, under the same names, it is another checkout too: other identities,
    // and made no earlier.
    const scratch = worktree(repo);
    const first = verify(scratch);
    git(repo, "worktree", "remove", "--force", scratch);
    assert.equal(verify(scratch), null);
    worktree(repo, basename(scratch));
    const again = verify(scratch);
    assert.deepEqual([again?.root, again?.project], [scratch, repo]);
    assert.ok(first && again && again.identity !== first.identity && again.since >= first.since);
    assert.equal(more, 0);
  } finally {
    db.close();
  }
});

// ---- binding and matching ----

test("the owner binds verified checkouts to an active workstream of their own project, and a top session in one of them is placed once", real, () => {
  const s = setup();
  try {
    const repo = repository();
    const [one, two] = [worktree(repo), worktree(repo)];
    const [stream, second] = [s.create(repo, "Checkout"), s.create(repo, "Second")];
    const [elsewhere, loose] = [s.create(repository(), "Elsewhere"), s.create(null, "Loose")];
    mkdirSync(join(one, "src"));
    s.session("claude:in-one", join(one, "src").toUpperCase());
    s.session("grok:in-one", one);
    s.session("claude:in-two", two);
    s.session("claude:in-main", repo);
    // None of these is placed: a folder that is gone, a session that began before the checkout was made, a
    // subordinate session, one not classified yet, and one the owner has placed.
    s.session("claude:gone", join(one, "removed"));
    s.session("claude:early", one, Date.now() - HOUR);
    s.session("codex:child", one, undefined, "codex:top");
    s.session("codex:unread", one, undefined, null, 0);
    s.session("claude:chosen", one);
    s.act("place-sessions", { sessions: ["claude:chosen"], target: { kind: "unassigned" } });
    const others = everythingElse(s.db);

    // Only a checkout's own canonical root, verified now, into an active workstream of the checkout's own project.
    for (const path of [join(one, "src"), one.toUpperCase(), `${one}\\`, join(root, "missing"), root])
      assert.equal(s.refuse("bind", { workstream: stream, path }), "unverified-checkout", path);
    for (const workstream of [elsewhere, loose]) assert.equal(s.refuse("bind", { workstream, path: one }), "other-project");
    assert.equal(s.refuse("bind", { workstream: randomUUID(), path: one }), "unknown-workstream");
    for (const path of ["", 7, null, undefined, `${one}\ud800`]) assert.equal(s.refuse("bind", { workstream: stream, path }), "invalid");
    assert.equal(s.refuse("bind", { workstream: stream, path: one, generation: 1 }), "invalid");
    assert.equal(s.refuse("bind", { workstream: stream, path: one, preview: false }), "invalid");
    assert.equal(s.refuse("archive", { workstream: second, preview: true }), "invalid");
    assert.equal(s.refuse("bind", { workstream: stream, path: one }, s.revision() + 1), "stale");
    s.state.identity = false;
    assert.equal(s.refuse("bind", { workstream: stream, path: one }), "unverified-checkout");
    s.state.identity = true;

    // A preview is checked as the write would be and says which sessions it would place. Nothing is written.
    const before = s.stored();
    const preview = s.act("bind", { workstream: stream, path: one, preview: true });
    assert.deepEqual([preview.changed, preview.preview, preview.placed], [false, true, ["claude:in-one", "grok:in-one"]]);
    assert.equal(s.stored(), before);
    // Bound, as that preview showed it: those sessions are placed, and open pages are told once.
    const told = s.state.changes;
    const bound = s.act("bind", { workstream: stream, path: one, fingerprint: preview.fingerprint });
    const first = bound.binding as string;
    assert.match(first, UUID);
    assert.deepEqual([bound.changed, bound.placed, s.state.changes], [true, ["claude:in-one", "grok:in-one"], told + 1]);
    assert.deepEqual(bound.snapshot, s.streams.snapshot());
    // Several checkouts in one workstream, the main one among them. A checkout has one active binding.
    const [other, main] = [s.bind(stream, two), s.bind(stream, repo)];
    assert.equal(s.refuse("bind", { workstream: second, path: one }), "bound");
    assert.equal(s.act("bind", { workstream: stream, path: one }).changed, false);
    assert.deepEqual(s.matches(), [
      ["claude:in-main", stream, main, 1, true],
      ["claude:in-one", stream, first, 1, true],
      ["claude:in-two", stream, other, 1, true],
      ["grok:in-one", stream, first, 1, true],
    ]);
    assert.deepEqual([first, other, main].map(s.bindingNow), Array(3).fill([stream, 1, "active", null]));

    // The owner's choice comes first. A matched session moved elsewhere keeps its match, which no longer applies;
    // returned to Automatic, it shows where the match put it.
    s.act("place-sessions", { sessions: ["grok:in-one"], target: { kind: "general", project: repo } });
    assert.deepEqual(s.matches()[3], ["grok:in-one", stream, first, 1, false]);
    s.act("place-sessions", { sessions: ["grok:in-one"], target: { kind: "automatic" } });
    assert.deepEqual(s.matches()[3], ["grok:in-one", stream, first, 1, true]);
    // A session the owner had placed was never matched. Returned to Automatic, it is looked at then.
    assert.equal(s.streams.observe("all"), false);
    const cleared = s.act("place-sessions", { sessions: ["claude:chosen"], target: { kind: "automatic" } });
    const [chosen] = cleared.snapshot.matches;
    assert.deepEqual([chosen.session, chosen.workstream, chosen.binding, chosen.applies], ["claude:chosen", stream, first, true]);
    // The rest are never placed, however often the engine looks, and looking again writes nothing and tells no one.
    const settled = s.stored();
    for (const read of [[], "all", ["claude:early", "codex:child", "codex:unread", "claude:gone"]] as const) assert.equal(s.streams.observe(read), false);
    assert.equal(s.stored(), settled);
    const placed = s.matches().map((m) => m[0]);
    assert.deepEqual(placed, ["claude:chosen", "claude:in-main", "claude:in-one", "claude:in-two", "grok:in-one"]);
    // No session, task, grant, message or billing record changed, and the engine wrote no choice for the owner.
    assert.equal(everythingElse(s.db), others);
    assert.equal(s.count("workstream_session_choices"), 4);
  } finally {
    s.done();
  }
});

test("the engine looks on its own: a new session is placed and announced once, and what changed since it looked is never overwritten", real, () => {
  const s = setup();
  try {
    const repo = repository();
    const tree = worktree(repo);
    const [a, b] = [s.create(repo, "Alpha"), s.create(repo, "Beta")];
    const binding = s.bind(a, tree);
    // A session's records arrive. Reading the organization places nothing, and nor does a look that names no
    // session: the engine's look at the session it has just read does.
    s.session("claude:new", tree);
    const [at, told] = [s.revision(), s.state.changes];
    assert.equal(s.streams.observe(), false);
    assert.deepEqual(s.matches(), []);
    assert.equal(s.look(), true);
    assert.deepEqual(s.matches(), [["claude:new", a, binding, 1, true]]);
    assert.deepEqual([s.revision(), s.state.changes], [at + 1, told + 1]);
    const settled = s.stored();
    for (const read of [["claude:new"], "all", []] as const) assert.equal(s.streams.observe(read), false);
    assert.equal(s.stored(), settled);

    // The owner places a session after the engine looked at it and before it writes: the owner's choice stands.
    s.session("claude:raced", tree);
    s.state.verifying = () => {
      s.act("place-sessions", { sessions: ["claude:raced"], target: { kind: "unassigned" } });
    };
    assert.equal(s.look(), false);
    assert.equal(s.state.verifying, undefined);
    assert.deepEqual([s.matches().length, s.streams.snapshot().sessions.map((c) => [c.session, c.target.kind])], [1, [["claude:raced", "unassigned"]]]);
    // The owner rebinds the checkout in that same moment: the session goes where the binding points now, at its
    // new generation, and never to the generation the engine had looked at. The earlier match is as it was.
    s.session("claude:late", tree);
    s.state.verifying = () => {
      s.act("rebind", { binding, workstream: b });
    };
    s.look();
    assert.deepEqual(s.matches(), [
      ["claude:late", b, binding, 2, true],
      ["claude:new", a, binding, 1, true],
    ]);
    // And unbinds it: nothing is placed through a binding that is gone.
    s.session("claude:last", tree);
    s.state.verifying = () => {
      s.act("unbind", { binding });
    };
    s.look();
    assert.equal(s.matches().length, 2);
    assert.equal(s.count("workstream_session_choices"), 1);
  } finally {
    s.done();
  }
});

test("a session whose records arrive late is looked at when the engine reads them, whatever times they carry", real, () => {
  const s = setup();
  try {
    const repo = repository();
    const tree = worktree(repo);
    const stream = s.create(repo, "Alpha");
    // An agent whose log the engine reads: each line is one session's record, with its folder and its own time.
    const log = join(root, `log-${++made}.jsonl`);
    const agent: Agent = {
      id: "claude",
      name: "Synthetic",
      discover: () => [log],
      parseLine: (record, _line, sink) => sink.session({ sessionId: record.id, cwd: record.cwd, at: record.at }),
    };
    const engine = new Engine(s.db, [agent]);
    const named: string[][] = [];
    engine.on("sessions", (keys: string[]) => {
      named.push(keys);
      s.streams.observe(keys);
    });
    engine.discover();
    // The organization's clock is an hour past the records' own times, and its first look, at every session, is made.
    s.state.ahead = HOUR;
    const binding = s.bind(stream, tree);
    // A session that began after the checkout was made. Its records are read only now: by their own times, an hour
    // before the last look. The engine names the session it read, and that session is looked at.
    writeFileSync(log, `${JSON.stringify({ id: "late", cwd: tree, at: Date.now() + 1000 })}\n`);
    assert.equal(engine.poll(), 1);
    assert.deepEqual([named, s.matches()], [[["claude:late"]], [["claude:late", stream, binding, 1, true]]]);
    // Nothing more is read: no session is named, and a look that names none reads and writes nothing.
    const settled = s.stored();
    assert.equal(engine.poll(), 0);
    assert.deepEqual([named.length, s.streams.observe(), s.stored()], [1, false, settled]);
  } finally {
    s.done();
  }
});

test("unbinding stops new matches and rebinding changes only later ones: what was matched stays until the owner moves it", real, () => {
  const s = setup();
  try {
    const repo = repository();
    const tree = worktree(repo);
    const [a, b] = [s.create(repo, "Alpha"), s.create(repo, "Beta")];
    for (const key of ["claude:one", "claude:two"]) s.session(key, tree);
    const binding = s.bind(a, tree);
    // One the owner has moved elsewhere isn't among the sessions a change to the binding affects.
    s.act("place-sessions", { sessions: ["claude:two"], target: { kind: "unassigned" } });
    // A session recorded since, which the engine hasn't looked at yet: it has no match and no choice.
    s.session("claude:fresh", tree);

    // Rebound to another workstream: the same binding at its next generation. The preview names, apart, the session
    // matched before, which stays where it is, and the one the next generation would place. It writes nothing.
    const before = s.stored();
    const preview = s.act("rebind", { binding, workstream: b, preview: true });
    assert.deepEqual([preview.changed, preview.preview, preview.affected, preview.placed, s.stored()], [false, true, ["claude:one"], ["claude:fresh"], before]);
    const moved = s.act("rebind", { binding, workstream: b, fingerprint: preview.fingerprint });
    assert.deepEqual([moved.changed, moved.binding, moved.affected, moved.placed], [true, binding, ["claude:one"], ["claude:fresh"]]);
    assert.deepEqual(s.bindingNow(binding), [b, 2, "active", null]);
    assert.equal(s.act("rebind", { binding, workstream: b }).changed, false);
    s.session("claude:three", tree);
    s.look();
    assert.deepEqual(s.matches(), [
      ["claude:fresh", b, binding, 2, true],
      ["claude:one", a, binding, 1, true],
      ["claude:three", b, binding, 2, true],
      ["claude:two", a, binding, 1, false],
    ]);
    // Moving an affected session is the owner's own, separate act.
    s.act("place-sessions", { sessions: ["claude:one"], target: { kind: "workstream", workstream: b } });
    assert.deepEqual(s.matches()[1], ["claude:one", a, binding, 1, false]);

    // Unbound: every generation is retired, the matches are kept, and nothing new is matched. An unbind places none.
    const unbinding = s.act("unbind", { binding, preview: true });
    assert.deepEqual([unbinding.affected, unbinding.placed, unbinding.fingerprint], [["claude:fresh", "claude:three"], undefined, undefined]);
    assert.deepEqual(s.act("unbind", { binding }).affected, ["claude:fresh", "claude:three"]);
    s.session("claude:four", tree);
    s.look();
    assert.equal(s.matches().length, 4);
    const generations = s.streams.snapshot().bindings.map((g) => [g.id, g.generation, g.workstream, g.state, g.endedAt !== null]);
    assert.deepEqual(generations, [
      [binding, 1, a, "retired", true],
      [binding, 2, b, "retired", true],
    ]);
    assert.equal(s.act("unbind", { binding }).changed, false);
    assert.equal(s.refuse("rebind", { binding, workstream: a }), "unbound");
    assert.equal(s.refuse("unbind", { binding, workstream: a }), "invalid");
    assert.equal(s.refuse("unbind", { binding: randomUUID() }), "unknown-binding");
    assert.equal(s.refuse("rebind", { binding: randomUUID(), workstream: a }), "unknown-binding");
    // Bound again by the owner, it is a new binding at its first generation, for sessions not matched before.
    const fresh = s.act("bind", { workstream: a, path: tree });
    assert.notEqual(fresh.binding, binding);
    assert.deepEqual([fresh.placed, fresh.affected], [["claude:four"], undefined]);
    assert.equal(s.matches().length, 5);
  } finally {
    s.done();
  }
});

test(
  "a bind or a rebind is written only as its preview showed it: a checkout made again in between is refused, and nothing of it is bound or placed",
  real,
  () => {
    const s = setup();
    try {
      const repo = repository();
      const tree = worktree(repo);
      const [a, b] = [s.create(repo, "Alpha"), s.create(repo, "Beta")];
      const remake = () => {
        git(repo, "worktree", "remove", "--force", tree);
        worktree(repo, basename(tree));
      };
      // Two sessions in the checkout: one that began the moment it was made, and one that began later.
      s.session("claude:before", tree, s.deps.checkouts.verify(tree)?.since);
      s.session("claude:one", tree);
      const bind = { workstream: a, path: tree };

      // A preview answers what the bind would place, and the fingerprint of what it verified. A write names one.
      const shown = s.act("bind", { ...bind, preview: true });
      const print = shown.fingerprint as string;
      assert.match(print, /^[0-9a-f]{64}$/);
      assert.deepEqual([shown.placed, shown.affected], [["claude:before", "claude:one"], undefined]);
      for (const fingerprint of [undefined, null, "", 7, print.slice(1), print.toUpperCase()])
        assert.equal(s.refuse("bind", { ...bind, fingerprint }), "invalid");
      assert.equal(s.refuse("bind", { ...bind, preview: true, fingerprint: print }), "invalid");
      assert.equal(s.refuse("unbind", { binding: randomUUID(), fingerprint: print }), "invalid");
      // It confirms that preview only: not a bind no preview answered, and not one to another workstream.
      assert.equal(s.refuse("bind", bind), "preview-changed");
      assert.equal(s.refuse("bind", { workstream: b, path: tree, fingerprint: print }), "preview-changed");

      // The checkout is removed and made again at its path, with the organization at the same revision. What stands
      // there is not what was shown: the write is refused whole, and nothing is bound or placed.
      const seen = s.revision();
      remake();
      assert.equal(s.refuse("bind", { ...bind, fingerprint: print }), "preview-changed");
      assert.deepEqual([s.revision(), s.streams.snapshot().bindings, s.matches()], [seen, [], []]);
      // Previewed again, it is the checkout that stands there now, without the session from before it was made. The
      // owner confirms that one.
      const fresh = s.act("bind", { ...bind, preview: true });
      assert.notEqual(fresh.fingerprint, print);
      assert.deepEqual(fresh.placed, ["claude:one"]);
      const bound = s.act("bind", { ...bind, fingerprint: fresh.fingerprint });
      const binding = bound.binding as string;
      const first = ["claude:one", a, binding, 1, true];
      assert.deepEqual([bound.changed, bound.placed, s.matches()], [true, ["claude:one"], [first]]);
      // A fingerprint confirms nothing at a later revision.
      assert.equal(s.refuse("bind", { ...bind, fingerprint: fresh.fingerprint }), "preview-changed");

      // A rebind confirms its preview the same way: not a bind's fingerprint, and not a rebind to another workstream.
      s.session("claude:two", tree);
      const move = { binding, workstream: b };
      const planned = s.act("rebind", { ...move, preview: true });
      assert.deepEqual([planned.affected, planned.placed], [["claude:one"], ["claude:two"]]);
      assert.equal(s.refuse("rebind", { ...move, fingerprint: fresh.fingerprint }), "preview-changed");
      assert.equal(s.refuse("rebind", { binding, workstream: a, fingerprint: planned.fingerprint }), "preview-changed");
      // The checkout is made again before the owner confirms: the binding and its match stay exactly as they were.
      remake();
      assert.equal(s.refuse("rebind", { ...move, fingerprint: planned.fingerprint }), "preview-changed");
      assert.deepEqual([s.bindingNow(binding), s.matches()], [[a, 1, "active", null], [first]]);
      // Confirmed against what stands there now, the next generation places only the session with no match. The one
      // matched before stays with the generation that matched it, and the one from before either remake is in neither.
      const again = s.act("rebind", { ...move, preview: true });
      assert.notEqual(again.fingerprint, planned.fingerprint);
      const rebound = s.act("rebind", { ...move, fingerprint: again.fingerprint });
      assert.deepEqual([rebound.changed, rebound.affected, rebound.placed], [true, ["claude:one"], ["claude:two"]]);
      assert.deepEqual(s.matches(), [first, ["claude:two", b, binding, 2, true]]);
    } finally {
      s.done();
    }
  },
);

test("a match outlives its checkout, a prune and a restart; a checkout made again at its path needs the owner and takes no earlier session", real, () => {
  const file = join(mkdtempSync(join(root, "ledger-")), "ledger.db");
  let s = setup(file);
  const otherDb = openDb(file);
  try {
    const repo = repository();
    const tree = worktree(repo);
    const stream = s.create(repo, "Alpha");
    s.session("claude:kept", tree);
    // A session that worked in this checkout and was never verified in it: the owner had placed it elsewhere.
    s.session("claude:earlier", tree, Date.now());
    s.act("place-sessions", { sessions: ["claude:earlier"], target: { kind: "unassigned" } });
    const binding = s.bind(stream, tree);
    const kept = ["claude:kept", stream, binding, 1, true];
    assert.deepEqual(s.matches(), [kept]);

    // The worktree is deleted and pruned, and the engine restarts: the match is as it was.
    rmSync(tree, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    git(repo, "worktree", "prune");
    assert.equal(s.streams.observe("all"), false);
    s.done();
    s = setup(file);
    assert.equal(s.streams.observe(), false);
    assert.deepEqual([s.matches(), s.bindingNow(binding)], [[kept], [stream, 1, "active", null]]);

    // A checkout is made again at the same path. It is another one: a session in it isn't matched, the binding is
    // suspended with the reason, and the checkout is only suggested. Looking again changes nothing more.
    worktree(repo, basename(tree));
    s.session("claude:after", tree);
    assert.equal(s.streams.observe("all"), true);
    assert.deepEqual([s.matches(), s.bindingNow(binding)], [[kept], [stream, 1, "inactive", "changed"]]);
    assert.deepEqual(s.streams.snapshot().suggestions, [{ root: tree, project: repo }]);
    assert.equal(s.streams.observe("all"), false);

    // The owner confirms the checkout that stands there now: the same binding, at its next generation. It places
    // the session that began in this checkout, and leaves the earlier match with the generation that made it.
    const shown = s.act("rebind", { binding, workstream: stream, preview: true });
    assert.deepEqual([shown.affected, shown.placed], [["claude:kept"], ["claude:after"]]);
    const again = s.act("rebind", { binding, workstream: stream, fingerprint: shown.fingerprint });
    assert.deepEqual(
      [again.changed, again.binding, again.affected, again.placed, again.snapshot.suggestions],
      [true, binding, ["claude:kept"], ["claude:after"], []],
    );
    assert.deepEqual(s.bindingNow(binding), [stream, 2, "active", null]);
    assert.deepEqual(s.matches(), [["claude:after", stream, binding, 2, true], kept]);
    // The session from before the checkout was made again is never attached to it, even on Automatic.
    s.act("place-sessions", { sessions: ["claude:earlier"], target: { kind: "automatic" } });
    assert.equal(s.streams.observe("all"), false);
    assert.equal(s.matches().length, 2);

    // Two windows loaded the same revision, previewed the same bind of one checkout, and confirm it. The first write
    // lands. The other is refused whole until it loads the organization again, and then finds what it asked for
    // already there.
    const second = worktree(repo);
    const other = new Workstreams(otherDb, { ...s.deps, onChange: undefined });
    const { fingerprint } = s.act("bind", { workstream: stream, path: second, preview: true });
    const bind = { action: "bind", workstream: stream, path: second, fingerprint, expectedRevision: s.revision() };
    assert.equal(other.apply(bind).changed, true);
    assert.equal(refusal(s.streams, bind), "stale");
    assert.equal(s.act("bind", { workstream: stream, path: second }).changed, false);
    assert.equal(s.streams.snapshot().bindings.filter((g) => g.root === second).length, 1);
  } finally {
    otherDb.close();
    s.done();
  }
});

test("an older repository moved to a bound path keeps its creation time, and still takes no session recorded there before", real, () => {
  const s = setup();
  try {
    const [older, path] = [repository(), repository()];
    const stream = s.create(path, "Alpha");
    const binding = s.bind(stream, path);
    const first = s.deps.checkouts.verify(path)!;
    renameSync(path, join(root, `away-${++made}`));
    renameSync(older, path);
    const moved = s.deps.checkouts.verify(path)!;
    // By its creation time alone, the repository there now could have held a session that began in the first one.
    assert.ok(moved.identity !== first.identity && moved.since <= first.since);
    s.session("claude:earlier", path, first.since);
    assert.equal(s.look(), true);
    assert.deepEqual([s.matches(), s.bindingNow(binding)], [[], [stream, 1, "inactive", "changed"]]);
    const shown = s.act("rebind", { binding, workstream: stream, preview: true });
    assert.deepEqual(shown.placed, []);
    assert.deepEqual(s.act("rebind", { binding, workstream: stream, fingerprint: shown.fingerprint }).placed, []);
    // A session that begins there from now on is placed. The earlier one is the owner's to place.
    s.session("claude:later", path);
    assert.equal(s.look(), true);
    assert.equal(s.streams.observe("all"), false);
    assert.deepEqual(s.matches(), [["claude:later", stream, binding, 2, true]]);
    s.act("place-sessions", { sessions: ["claude:earlier"], target: { kind: "workstream", workstream: stream } });
    assert.equal(s.streams.snapshot().sessions[0].applies, true);
  } finally {
    s.done();
  }
});

for (const how of ["rebind", "unbind", "archive"])
  test(`another checkout at a bound path takes only what begins once it is confirmed, and one that returns gets no earlier bound back (${how})`, () => {
    const s = synthetic();
    try {
      const first = s.bind(s.a).binding;
      if (how === "unbind") s.act("unbind", { binding: first });
      if (how === "archive") s.act("archive", { workstream: s.a });
      // The older checkout is moved in. No look sees it before the owner confirms it: the path's history is enough.
      s.state.standing = OLDER;
      s.state.now = 20_000;
      s.session("earlier", 3000);
      s.session("just-before", 19_999);
      const to = how === "rebind" ? s.a : s.b;
      const second = how === "rebind" ? s.act("rebind", { binding: first, workstream: to }) : s.bind(to);
      const id = second.binding;
      assert.deepEqual([second.changed, second.placed, id === first], [true, [], how === "rebind"]);
      s.session("after", 20_000);
      s.look("earlier", "just-before", "after");
      const generation = how === "rebind" ? 2 : 1;
      const after = ["claude:after", to, id, generation, true];
      assert.deepEqual(s.matches(), [after]);

      // The first checkout is put back, after a restart. It is the one bound first, and its earlier bound is not
      // restored: what was recorded while the other stood there isn't its own.
      s.restart();
      s.state.standing = FIRST;
      s.state.now = 30_000;
      s.session("between", 25_000);
      assert.deepEqual(s.act("rebind", { binding: id, workstream: to }).placed, []);
      // Unbound and bound again with no other checkout there, it keeps the bound it has, neither later nor earlier.
      s.act("unbind", { binding: id });
      s.state.now = 40_000;
      s.session("while-unbound", 35_000);
      const again = s.bind(to);
      assert.deepEqual(again.placed, ["claude:while-unbound"]);
      assert.deepEqual(s.matches(), [after, ["claude:while-unbound", to, again.binding, 1, true]]);
    } finally {
      s.db.close();
    }
  });

for (const how of ["unbind", "archive"])
  test(`another checkout seen at a path whose binding has ended or is suspended breaks its continuity for good (${how})`, () => {
    const s = synthetic();
    try {
      const binding = s.bind(s.a).binding;
      s.act(how, how === "unbind" ? { binding } : { workstream: s.a });
      s.state.standing = OLDER;
      s.session("other", 12_000);
      assert.equal(s.look("other"), true);
      const seen = [s.a, 1, how === "unbind" ? "retired" : "inactive", "changed"];
      assert.deepEqual(s.bindingNow(binding), seen);
      assert.equal(s.look("other"), false);

      // The first checkout stands there again. Restoring doesn't take it up, and the owner's own bind or rebind
      // doesn't attach the session that was in the other one.
      s.restart();
      s.state.standing = FIRST;
      s.state.now = 20_000;
      if (how === "archive") {
        s.act("restore", { workstream: s.a });
        assert.deepEqual([s.bindingNow(binding), s.matches()], [seen, []]);
      }
      const again = how === "archive" ? s.act("rebind", { binding, workstream: s.a }) : s.bind(s.a);
      assert.deepEqual([again.changed, again.placed], [true, []]);
      s.session("after", 20_000);
      s.look("other", "after");
      assert.deepEqual(s.matches(), [["claude:after", s.a, again.binding, how === "archive" ? 2 : 1, true]]);
    } finally {
      s.db.close();
    }
  });

for (const how of ["by a look", "only as the owner confirms", "by a look, and gone again"])
  test(`a checkout replaced before its path's first binding leaves its sessions out of the one bound there (seen ${how})`, () => {
    const s = synthetic();
    try {
      // The engine sees an unbound checkout and suggests it. Keeping what it saw takes no revision.
      const revision = s.ask({ action: "archive", workstream: s.b }).snapshot.revision;
      s.session("first", 3000);
      assert.equal(s.look("first"), true);
      assert.deepEqual(s.sighting(), [["first", 0]]);
      const placed = s.act("place-sessions", { sessions: ["claude:first"], target: { kind: "unassigned" } });
      assert.equal(placed.snapshot.revision, revision + 1);
      s.restart();

      // Another checkout, made earlier, takes its place. A look that sees it keeps that, once, and tells no one.
      s.state.standing = OLDER;
      if (how !== "only as the owner confirms") {
        s.session("other", 12_000);
        s.look("other");
        assert.deepEqual(s.sighting(), [["first", 1]]);
        const settled = s.stored();
        assert.equal(s.look("other"), false);
        assert.equal(s.stored(), settled);
        s.restart();
      }
      if (how === "by a look, and gone again") s.state.standing = FIRST;

      // The first binding takes nothing from before the owner confirmed it: no session read since, however late its
      // records arrive, nor the one the owner returns to Automatic. A restart changes none of that.
      s.state.now = 20_000;
      const bound = s.bind(s.a);
      assert.deepEqual([bound.changed, bound.placed], [true, []]);
      s.session("delayed", 4000);
      s.look("delayed");
      s.act("place-sessions", { sessions: ["claude:first"], target: { kind: "automatic" } });
      assert.deepEqual(s.matches(), []);
      s.restart();
      s.look();
      assert.deepEqual(s.matches(), []);
      // What begins there from now on is placed.
      s.session("fresh", 20_000);
      assert.equal(s.look("fresh"), true);
      assert.deepEqual(s.matches(), [["claude:fresh", s.a, bound.binding, 1, true]]);
    } finally {
      s.db.close();
    }
  });

test("an unbound checkout that was never replaced still takes its earlier sessions at its first binding, after a restart too", () => {
  const s = synthetic();
  try {
    s.session("first", 3000);
    s.look("first");
    const settled = s.stored();
    assert.equal(s.look("first"), false);
    s.restart();
    s.look();
    // After the restart the pages are told of the suggestion again. The ledger is as it was.
    s.state.changes--;
    assert.equal(s.stored(), settled);
    const bound = s.bind(s.a);
    assert.deepEqual(bound.placed, ["claude:first"]);
    assert.deepEqual(s.matches(), [["claude:first", s.a, bound.binding, 1, true]]);
  } finally {
    s.db.close();
  }
});

test("a replacement only a preview saw is written by the next look, not by the preview, and voids the confirmation of an earlier one", () => {
  const s = synthetic();
  try {
    const bind = { action: "bind", workstream: s.a, path: AT };
    const voided = (fingerprint: unknown) => assert.equal(refusal({ apply: s.ask }, { ...bind, fingerprint }), "preview-changed");
    s.session("first", 3000);
    s.look("first");
    const shown = s.ask({ ...bind, preview: true });
    assert.deepEqual(shown.placed, ["claude:first"]);

    // The owner previews again while another checkout stands there, and then the first one is back.
    const before = s.stored();
    s.state.standing = OLDER;
    assert.deepEqual(s.ask({ ...bind, preview: true }).placed, []);
    s.state.standing = FIRST;
    voided(shown.fingerprint);
    assert.equal(s.stored(), before);
    // The engine's next look keeps it, though it names no session, so a restart doesn't lose it.
    assert.equal(s.look(), false);
    assert.deepEqual(s.sighting(), [["first", 1]]);
    s.restart();
    voided(shown.fingerprint);
    s.state.now = 20_000;
    const first = s.bind(s.a);
    assert.deepEqual([first.changed, first.placed], [true, []]);

    // The same at a path whose binding has ended: its next binding starts when it is confirmed.
    s.act("unbind", { binding: first.binding });
    s.session("between", 25_000);
    s.state.now = 30_000;
    s.state.standing = OLDER;
    s.ask({ ...bind, preview: true });
    s.state.standing = FIRST;
    assert.deepEqual(s.bind(s.a).placed, []);
    assert.deepEqual(s.matches(), []);
  } finally {
    s.db.close();
  }
});

for (const how of ["archive", "unbind"])
  test(`restoring never reclaims a checkout bound elsewhere since, though that binding has ended too (${how})`, () => {
    const s = synthetic();
    try {
      const first = s.bind(s.a).binding;
      s.act("archive", { workstream: s.a });
      const second = s.bind(s.b).binding;
      s.act(how, how === "unbind" ? { binding: second } : { workstream: s.b });
      s.restart();
      s.act("restore", { workstream: s.a });
      assert.deepEqual(s.bindingNow(first), [s.a, 1, "inactive", "reassigned"]);
      s.session("new", 5000);
      s.look("new");
      assert.deepEqual(s.matches(), []);
      // Archived and restored again, it is still reassigned.
      s.act("archive", { workstream: s.a });
      s.act("restore", { workstream: s.a });
      assert.deepEqual(s.bindingNow(first), [s.a, 1, "inactive", "reassigned"]);
      if (how === "archive") {
        // The binding that has the checkout is the one a restore brings back.
        s.act("restore", { workstream: s.b });
        assert.deepEqual(s.bindingNow(second), [s.b, 1, "active", null]);
        assert.deepEqual(s.matches(), [["claude:new", s.b, second, 1, true]]);
        s.act("unbind", { binding: second });
      }
      // The owner can still take it back, explicitly.
      assert.equal(s.act("rebind", { binding: first, workstream: s.a }).changed, true);
      assert.deepEqual(s.bindingNow(first), [s.a, 2, "active", null]);
    } finally {
      s.db.close();
    }
  });

test("a match stops applying once a later record shows the session began before the checkout was made, and is kept as history", () => {
  const s = synthetic();
  try {
    const binding = s.bind(s.a).binding;
    const log = join(root, `log-${++made}.jsonl`);
    const agent: Agent = {
      id: "claude",
      name: "Synthetic",
      discover: () => [log],
      parseLine: (record, _line, sink) => sink.session({ sessionId: "one", cwd: AT, at: record.at }),
    };
    const engine = new Engine(s.db, [agent]);
    engine.on("sessions", () => s.look("one"));
    engine.discover();
    const read = (at: number) => {
      appendFileSync(log, `${JSON.stringify({ at })}\n`);
      assert.equal(engine.poll(), 1);
    };
    const stored = () => JSON.stringify(s.db.prepare("SELECT * FROM workstream_session_matches").all());
    const match = (applies: boolean) => [["claude:one", s.a, binding, 1, applies]];
    read(3000);
    assert.deepEqual(s.matches(), match(true));
    const kept = stored();
    // An earlier start that is still after the checkout was made contradicts nothing.
    read(2000);
    assert.deepEqual(s.matches(), match(true));
    read(1000);
    for (const again of [() => {}, s.restart]) {
      again();
      assert.deepEqual([s.matches(), stored()], [match(false), kept]);
    }
    // It shows nowhere through the match, so a change to the binding doesn't affect it. The owner can still place it.
    assert.deepEqual(s.act("unbind", { binding, preview: true }).affected, []);
    const placed = s.act("place-sessions", { sessions: ["claude:one"], target: { kind: "workstream", workstream: s.a } });
    assert.equal(placed.snapshot.sessions[0].applies, true);
    assert.deepEqual([s.matches(), stored()], [match(false), kept]);
  } finally {
    s.db.close();
  }
});

test("archiving suspends a workstream's bindings and keeps everything readable; restoring verifies each again and takes nothing back", real, () => {
  const s = setup();
  try {
    const repo = repository();
    const [kept, moved, lost, remade] = [worktree(repo), worktree(repo), worktree(repo), worktree(repo)];
    const [a, b] = [s.create(repo, "Alpha"), s.create(repo, "Beta")];
    s.session("claude:one", kept);
    const ids = [kept, moved, lost, remade].map((path) => s.bind(a, path));
    const matched = ["claude:one", a, ids[0], 1, true];

    s.act("archive", { workstream: a });
    assert.deepEqual(ids.map(s.bindingNow), Array(4).fill([a, 1, "inactive", "archived"]));
    assert.deepEqual(s.matches(), [matched]);
    // Archived, it matches nothing new and takes no binding. Its checkouts are free to be bound elsewhere.
    s.session("claude:two", kept);
    s.look();
    assert.deepEqual(s.matches(), [matched]);
    assert.equal(s.refuse("bind", { workstream: a, path: kept }), "archived");
    assert.equal(s.refuse("rebind", { binding: ids[0], workstream: a }), "archived");
    const elsewhere = s.bind(b, moved);
    git(repo, "worktree", "remove", "--force", lost);
    git(repo, "worktree", "remove", "--force", remade);
    worktree(repo, basename(remade));

    // Restored, each binding is verified again. The checkout bound elsewhere meanwhile, the one that is gone and
    // the one made again stay inactive, each with its reason. The one unchanged matches again.
    s.act("restore", { workstream: a });
    assert.deepEqual(ids.map(s.bindingNow), [
      [a, 1, "active", null],
      [a, 1, "inactive", "reassigned"],
      [a, 1, "inactive", "missing"],
      [a, 1, "inactive", "changed"],
    ]);
    assert.deepEqual(s.bindingNow(elsewhere), [b, 1, "active", null]);
    assert.deepEqual(s.matches(), [matched, ["claude:two", a, ids[0], 1, true]]);

    // The owner settles each. A checkout bound elsewhere is never taken back, and one that is gone can't be bound.
    assert.equal(s.refuse("rebind", { binding: ids[1], workstream: a }), "bound");
    assert.equal(s.refuse("rebind", { binding: ids[2], workstream: a }), "unverified-checkout");
    assert.equal(s.act("unbind", { binding: ids[2] }).changed, true);
    assert.equal(s.act("rebind", { binding: ids[3], workstream: a }).changed, true);
    s.act("unbind", { binding: elsewhere });
    assert.equal(s.act("rebind", { binding: ids[1], workstream: a }).changed, true);
    assert.deepEqual(ids.map(s.bindingNow), [
      [a, 1, "active", null],
      [a, 2, "active", null],
      [a, 1, "retired", null],
      [a, 2, "active", null],
    ]);
  } finally {
    s.done();
  }
});

test("an unbound verified checkout a recent top session works in is only suggested: nothing is placed until the owner binds it", real, () => {
  const s = setup();
  try {
    const repo = repository();
    const tree = worktree(repo);
    const stream = s.create(repo, "Alpha");
    s.session("claude:one", tree);
    // Not a reason to suggest the main checkout: a session long quiet, and a subordinate one.
    s.session("claude:quiet", repo, Date.now() - 30 * 24 * HOUR);
    s.session("codex:child", repo, undefined, "codex:top");
    const [at, told] = [s.revision(), s.state.changes];
    assert.equal(s.streams.observe(), true);
    assert.deepEqual(s.streams.snapshot().suggestions, [{ root: tree, project: repo }]);
    // A suggestion is no part of the ledger: nothing is bound or matched, and no revision is taken. Pages are told
    // once, and not again while the engine sees the same.
    for (const read of [["claude:one"], "all"] as const) assert.equal(s.streams.observe(read), false);
    assert.deepEqual([s.revision(), s.state.changes, s.matches(), s.streams.snapshot().bindings], [at, told + 1, [], []]);
    // Bound by the owner, it is no longer suggested.
    const bound = s.act("bind", { workstream: stream, path: tree });
    assert.deepEqual([bound.placed, bound.snapshot.suggestions], [["claude:one"], []]);
  } finally {
    s.done();
  }
});
