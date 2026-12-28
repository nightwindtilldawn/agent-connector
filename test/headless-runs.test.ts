// Headless runs (src/headless-runs.ts): which sessions a command ran by itself, where they belong, and whether a
// review is active, completed or interrupted. Hand-made logs in a temporary folder, read by the real engine and the
// real turn records. No agent is started.
import "./empty-homes.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "ac-headless-"));
const opened: Array<{ close(): void }> = [];
after(() => {
  for (const db of opened) db.close();
  rmSync(root, { recursive: true, force: true });
});
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.CODEX_HOME = join(root, "codex");

const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { codex } = await import("../src/agents/codex.ts");
const { TurnRecords } = await import("../src/turn-records.ts");
const { HEADLESS_SCAN, headlessRuns } = await import("../src/headless-runs.ts");
type TurnEvidence = import("../src/turn-records.ts").TurnEvidence;

const T = Date.parse("2026-12-27T03:00:00.000Z");
const MIN = 60_000;
const iso = (at: number) => new Date(at).toISOString();
let n = 0;
const uuid = () => `01a2b6e7-0000-7000-8000-${String(++n).padStart(12, "0")}`;

/** A Codex thread's log, written a line at a time as Codex writes it. */
function thread(originator: string, cwd: string, at: number) {
  const id = uuid();
  const dir = join(root, "codex", "sessions", "2026", "12", "27");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-12-27T03-00-00-${id}.jsonl`);
  const line = (at: number, type: string, payload: object) => appendFileSync(path, `${JSON.stringify({ timestamp: iso(at), type, payload })}\n`);
  writeFileSync(path, "");
  line(at, "session_meta", { id, timestamp: iso(at), cwd, originator, source: originator === "codex_exec" ? "exec" : "vscode", model_provider: "openai" });
  let turn = 0;
  return {
    key: `codex:${id}`,
    /** A turn begins, under this sandbox policy. */
    begin(at: number, sandbox: string) {
      turn++;
      line(at, "event_msg", { type: "task_started", turn_id: `t${turn}` });
      line(at, "turn_context", { turn_id: `t${turn}`, cwd, model: "test-model", sandbox_policy: { type: sandbox } });
      line(at, "event_msg", { type: "user_message", message: "Review the change in this folder." });
    },
    finish: (at: number) => line(at, "event_msg", { type: "task_complete", turn_id: `t${turn}` }),
    fail: (at: number) => line(at, "event_msg", { type: "task_complete", turn_id: `t${turn}`, error: { codex_error_info: "other" } }),
    stop: (at: number) => line(at, "event_msg", { type: "turn_aborted", turn_id: `t${turn}`, reason: "interrupted" }),
  };
}

/** A ledger of its own. Every ledger reads the one Codex home, so each test has folders, and so projects, of its own. */
function ledger(name: string) {
  const db = openDb(join(root, `${name}.db`));
  opened.push(db);
  const alpha = join(root, `${name}-alpha`);
  const beta = join(root, `${name}-beta`);
  const clock = { t: T };
  const says = new Map<string, TurnEvidence>();
  const engine = new Engine(db, [codex]);
  const records = new TurnRecords(db, { since: T - MIN, now: () => clock.t, ticks: () => clock.t, evidence: (session) => says.get(session) ?? "unknown" });
  engine.on("turn", (e: any) => records.onTurn(e));
  const read = () => {
    engine.discover();
    engine.poll();
  };
  const projects = new Map<string, string>([
    [alpha, "p-alpha"],
    [beta, "p-beta"],
  ]);
  const placed = new Map<string, Map<string, string | null>>();
  const runs = (project?: string | null, limit?: number, since?: number) =>
    headlessRuns(
      db,
      {
        headless: (agent, client) => (agent === "codex" ? (codex.headless?.(client) ?? false) : false),
        projectOf: (cwd) => (cwd ? (projects.get(cwd) ?? null) : null),
        workstreams: (at) => placed.get(at) ?? new Map(),
      },
      project,
      limit,
      since,
    );
  return { db, clock, says, records, read, runs, placed, alpha, beta };
}

test("a headless run is known by its own log's client name, and an ordinary session is not one", () => {
  const l = ledger("which");
  const review = thread("codex_exec", l.alpha, T);
  const desktop = thread("Codex Desktop", l.alpha, T);
  review.begin(T + 1000, "read-only");
  desktop.begin(T + 1000, "read-only");
  l.read();
  assert.deepEqual(
    l.runs("p-alpha").runs.map((r) => [r.session, r.agent, r.kind, r.state]),
    [[review.key, "codex", "review", "active"]],
  );
  assert.equal(codex.headless?.(null), false);
  assert.equal(codex.headless?.("agent_connector"), false);
});

test("active, completed and interrupted reviews are told apart, and what can't be told is unknown", async () => {
  const l = ledger("states");
  const cwd = l.alpha;
  const active = thread("codex_exec", cwd, T);
  const done = thread("codex_exec", cwd, T);
  const stopped = thread("codex_exec", cwd, T);
  const failed = thread("codex_exec", cwd, T);
  const gone = thread("codex_exec", cwd, T);
  const never = thread("codex_exec", cwd, T);
  for (const t of [active, done, stopped, failed, gone]) t.begin(T + 1000, "read-only");
  done.finish(T + 2 * MIN);
  stopped.stop(T + 2 * MIN);
  failed.fail(T + 2 * MIN);
  l.read();
  const state = () => new Map(l.runs().runs.map((r) => [r.session, [r.state, r.ended]]));
  assert.deepEqual(state().get(active.key), ["active", null]);
  assert.deepEqual(state().get(done.key), ["completed", "finished"]);
  assert.deepEqual(state().get(stopped.key), ["interrupted", "stopped"]);
  assert.deepEqual(state().get(failed.key), ["interrupted", "error"]);
  // Its log says nothing of an end. Until its process is known to be gone it is active, not guessed at.
  assert.deepEqual(state().get(gone.key), ["active", null]);
  // No turn of it is on record: nothing says how it stands.
  assert.deepEqual(state().get(never.key), ["unknown", null]);

  // The command's process is gone and its log has no end: interrupted, by the turn records' own rule.
  l.says.set(gone.key, "gone");
  l.says.set(active.key, "running");
  l.clock.t = T + 11 * MIN;
  await l.records.reconcile();
  await l.records.reconcile();
  assert.deepEqual(state().get(gone.key), ["interrupted", "interrupted"]);
  assert.deepEqual(state().get(active.key), ["active", null]);

  // A review that is resumed is the same run with one more turn: active again, then completed.
  done.begin(T + 20 * MIN, "read-only");
  l.read();
  assert.deepEqual(state().get(done.key), ["active", null]);
  done.finish(T + 25 * MIN);
  l.read();
  const again = l.runs().runs.find((r) => r.session === done.key);
  assert.deepEqual([again?.state, again?.turns, again?.turnStartedAt, again?.turnEndedAt], ["completed", 2, T + 20 * MIN, T + 25 * MIN]);
});

test("a run that could only read is a review, and one that could ever write is not", () => {
  const l = ledger("access");
  const cwd = l.alpha;
  const reads = thread("codex_exec", cwd, T);
  const writes = thread("codex_exec", cwd, T);
  const later = thread("codex_exec", cwd, T);
  const silent = thread("codex_exec", cwd, T);
  reads.begin(T + 1000, "read-only");
  writes.begin(T + 1000, "workspace-write");
  later.begin(T + 1000, "read-only");
  later.finish(T + 2000);
  l.read();
  const kind = () => new Map(l.runs().runs.map((r) => [r.session, [r.kind, r.access]]));
  assert.deepEqual(kind().get(reads.key), ["review", "read-only"]);
  assert.deepEqual(kind().get(writes.key), ["run", "write"]);
  assert.deepEqual(kind().get(later.key), ["review", "read-only"]);
  // A log that says nothing of what its turns could do isn't taken for a review.
  assert.deepEqual(kind().get(silent.key), ["run", null]);
  // Resumed with more than it had: no longer a review, and it stays so.
  later.begin(T + 3000, "danger-full-access");
  later.finish(T + 4000);
  later.begin(T + 5000, "read-only");
  l.read();
  assert.deepEqual(kind().get(later.key), ["run", "write"]);
  // Its storage has no way round that: no delete, no insert over a record, no replace, no update that says less.
  for (const sql of [
    "DELETE FROM session_access WHERE session = ?",
    "INSERT INTO session_access(session, access) VALUES (?, 'read-only')",
    "INSERT OR REPLACE INTO session_access(session, access) VALUES (?, 'read-only')",
    "UPDATE session_access SET access = 'read-only' WHERE session = ?",
  ])
    assert.throws(() => l.db.prepare(sql).run(later.key), /kept as the most it was given/, sql);
  assert.deepEqual(kind().get(later.key), ["run", "write"]);
  // The computer's clock was set back to before the session began. A turn of its own that could write still counts:
  // it comes after the session's first turn, so it is no line copied from a session this one forked.
  reads.finish(T + 2000);
  reads.begin(T - 5 * MIN, "workspace-write");
  l.read();
  assert.deepEqual(kind().get(reads.key), ["run", "write"]);
  // A session the ledger had before it kept this record (as the upgrade marks each one): what its earlier turns could
  // do isn't known, so a turn that can only read doesn't make it a review. One that can write is known from then on.
  const earlier = thread("codex_exec", cwd, T);
  l.db.prepare("INSERT INTO session_access(session, access) VALUES (?, 'unknown')").run(earlier.key);
  earlier.begin(T + 1000, "read-only");
  l.read();
  assert.deepEqual(kind().get(earlier.key), ["run", null]);
  earlier.finish(T + 2000);
  earlier.begin(T + 3000, "workspace-write");
  l.read();
  assert.deepEqual(kind().get(earlier.key), ["run", "write"]);
});

test("each run is shown in its folder's project and the workstream its session is placed in", () => {
  const l = ledger("where");
  const a = thread("codex_exec", l.alpha, T);
  const a2 = thread("codex_exec", l.alpha, T);
  const b = thread("codex_exec", l.beta, T);
  const none = thread("codex_exec", join(root, "where-elsewhere"), T);
  a.begin(T + 9000, "read-only");
  a2.begin(T + 5000, "read-only");
  b.begin(T + 5000, "read-only");
  none.begin(T + 5000, "read-only");
  l.read();
  l.placed.set("p-alpha", new Map([[a.key, "ws-review"]]));
  const where = (project?: string | null) => l.runs(project).runs.map((r) => [r.session, r.project, r.workstream]);
  // Newest first, each in its own project, and in a workstream only where its session is placed in one.
  assert.deepEqual(where("p-alpha"), [
    [a.key, "p-alpha", "ws-review"],
    [a2.key, "p-alpha", null],
  ]);
  // A session its project's places name nowhere is one whose place couldn't be read, which is said. One they name
  // as being in no workstream is in none, and isn't among those.
  assert.deepEqual(l.runs("p-alpha").unplaced, [a2.key]);
  l.placed.set(
    "p-alpha",
    new Map<string, string | null>([
      [a.key, "ws-review"],
      [a2.key, null],
    ]),
  );
  assert.deepEqual([where("p-alpha")[1], l.runs("p-alpha").unplaced], [[a2.key, "p-alpha", null], undefined]);
  l.placed.set("p-alpha", new Map([[a.key, "ws-review"]]));
  assert.deepEqual(where("p-beta"), [[b.key, "p-beta", null]]);
  assert.deepEqual(where("p-other"), []);
  // Asked for no project: the runs whose folder is in none. Asked for all: every one, with its project.
  assert.ok(where(null).some((w) => w[0] === none.key) && where(null).every((w) => w[1] === null));
  const all = new Map(where().map((w) => [w[0], w[1]]));
  assert.deepEqual([all.get(a.key), all.get(b.key), all.get(none.key)], ["p-alpha", "p-beta", null]);
  // Bounded: the newest are listed and the rest are counted.
  const few = l.runs("p-alpha", 1);
  assert.deepEqual([few.runs.map((r) => r.session), few.more], [[a.key], 1]);
});

test("a read of one stretch takes every run written to in it, however many newer runs there are elsewhere", () => {
  const l = ledger("stretch");
  const mine = thread("codex_exec", l.alpha, T);
  mine.begin(T + 1000, "read-only");
  l.read();
  const { client, updated_at: at } = l.db.prepare("SELECT client, updated_at FROM sessions WHERE key = ?").get(mine.key) as {
    client: string;
    updated_at: number;
  };
  // More newer runs of the same client, in another project, than one look at the newest takes.
  const elsewhere = l.db.prepare("INSERT INTO sessions(key, agent, session_id, cwd, client, started_at, updated_at) VALUES (?, 'codex', ?, ?, ?, ?, ?)");
  l.db.exec("BEGIN");
  for (let i = 0; i <= HEADLESS_SCAN; i++) elsewhere.run(`codex:elsewhere-${i}`, `elsewhere-${i}`, l.beta, client, at + MIN, at + MIN + i);
  l.db.exec("COMMIT");
  // A listing with no stretch looks at the newest only, so this run is past it.
  assert.deepEqual(l.runs("p-alpha").runs, []);
  // A stretch is read whole: the time is asked for before anything is cut, and the project after it.
  const stretch = l.runs("p-alpha", Number.POSITIVE_INFINITY, at - MIN);
  assert.deepEqual([stretch.runs.map((r) => r.session), stretch.more], [[mine.key], 0]);
  assert.equal(l.runs("p-beta", Number.POSITIVE_INFINITY, at - MIN).runs.length, HEADLESS_SCAN + 1);
  // Nothing from before the stretch is in it.
  assert.deepEqual(l.runs("p-alpha", Number.POSITIVE_INFINITY, at + 1).runs, []);
});
