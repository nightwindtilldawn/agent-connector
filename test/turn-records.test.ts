// Turn records (src/turn-records.ts): a turn is saved when it starts, so a stopped engine doesn't lose it, and is
// closed with how it ended: by the agent's own log first, and as interrupted only when the session's process or
// thread is known to be gone. Temporary ledgers, logs and folders only. No agent is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-turns-"));
const trackers: Array<{ settled(): Promise<void> }> = [];
after(async () => {
  await Promise.all(trackers.map((t) => t.settled()));
  rmSync(root, { recursive: true, force: true });
});
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.GROK_BOT_DIR = join(root, "grok-bot-none");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");

const { TURN_ENDINGS } = await import("../src/api-types.ts");
const { openDb, tidyLedger, TURN_CHANGES_KEEP_MS } = await import("../src/db.ts");
const { MIGRATIONS, SCHEMA_VERSION } = await import("../src/migrations.ts");
const { Engine } = await import("../src/engine.ts");
const { claude } = await import("../src/agents/claude.ts");
const { codex } = await import("../src/agents/codex.ts");
const { TurnChanges, turnChangesOf } = await import("../src/turn-changes.ts");
const { WorkspaceSnapshots } = await import("../src/workspace-snapshots.ts");
const { TurnRecords, checkoutHead, lastTurn, markTurnChanges, turnsBetween } = await import("../src/turn-records.ts");
const { claudeTurnEvidence } = await import("../src/messaging/integrations/claude.ts");
const { codexIntegration } = await import("../src/messaging/integrations/codex.ts");
type TurnEvidence = import("../src/turn-records.ts").TurnEvidence;
type TurnMark = import("../src/agents/types.ts").TurnMark;
type TurnMove = import("../src/turn-records.ts").TurnMove;

const T = Date.UTC(2026, 11, 20, 12);
const MIN = 60_000;
const iso = (at: number) => new Date(at).toISOString();
const rows = (db: any) => db.prepare("SELECT * FROM turn_records ORDER BY id").all() as any[];
const mark = (sessionId: string, phase: "start" | "end", at: number, ended?: TurnMark["ended"], turn?: string) => ({
  agent: "claude",
  sessionId,
  phase,
  at,
  ...(ended && { ended }),
  ...(turn && { turn }),
});

/** A recorder on a clock the test moves, with evidence the test sets. */
function recorder(db: any, since = T) {
  const clock = { t: since };
  const says = new Map<string, TurnEvidence | Error>();
  const records = new TurnRecords(db, {
    since,
    now: () => clock.t,
    evidence(session: string) {
      const found = says.get(session) ?? "unknown";
      if (found instanceof Error) throw found;
      return found;
    },
  });
  return { records, clock, says };
}

/**
 * Gives Claude sessions a log the engine has read to its end. The runtime's evidence about a session counts only
 * then: with no log known, or one not read through, nothing is concluded.
 */
const quietLog = join(root, "quiet.jsonl");
function logged(db: any, ...ids: string[]) {
  if (!existsSync(quietLog)) writeFileSync(quietLog, "{}\n");
  const st = statSync(quietLog);
  db.prepare("INSERT OR REPLACE INTO files (path, agent, offset, size, mtime) VALUES (?, 'claude', ?, ?, ?)").run(quietLog, st.size, st.size, st.mtimeMs);
  for (const id of ids) {
    db.prepare("INSERT OR IGNORE INTO sessions (key, agent, session_id) VALUES (?, 'claude', ?)").run(`claude:${id}`, id);
    db.prepare("UPDATE sessions SET file = ? WHERE key = ?").run(quietLog, `claude:${id}`);
  }
}

/** Every turn mark a reader gives for these log lines. */
function marks(agent: any, lines: any[], path: string): TurnMark[] {
  const out: TurnMark[] = [];
  const sink = new Proxy({ turn: (m: TurnMark) => out.push(m) } as any, { get: (target, key) => target[key] ?? (() => {}) });
  const state = {};
  for (const [n, v] of lines.entries()) agent.parseLine(v, { path, offset: n, state }, sink);
  return out;
}

// --- The table -----------------------------------------------------------------------------------------------------

test("a version-38 ledger upgrades: what it held stays, and the new table holds the endings and nothing else", () => {
  const file = join(root, "upgrade.db");
  const old = openDb(
    file,
    MIGRATIONS.filter((m) => m.version < 39),
  );
  assert.equal((old.prepare("PRAGMA user_version").get() as any).user_version, 38);
  assert.equal(old.prepare("SELECT name FROM sqlite_master WHERE name = 'turn_records'").get(), undefined);
  old.prepare("INSERT INTO sessions (key, agent, session_id, updated_at) VALUES ('claude:s1', 'claude', 's1', ?)").run(T);
  old.prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, files) VALUES ('claude:s1', ?, ?, 'complete', '[]')").run(T, T + 1000);
  old.close();

  const db = openDb(file);
  assert.equal((db.prepare("PRAGMA user_version").get() as any).user_version, SCHEMA_VERSION);
  assert.ok(SCHEMA_VERSION >= 39);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM turn_changes").get() as any).n, 1, "the file-change record stays");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as any).n, 1);
  assert.deepEqual(rows(db), []);

  // Storage holds `ended` to the shared list: each of its values, and no other.
  const add = db.prepare("INSERT INTO turn_records (session, started_at, ended_at, ended, closed_by) VALUES (?, ?, ?, ?, 'log')");
  for (const [n, ended] of TURN_ENDINGS.entries()) add.run(`claude:e${n}`, T, T + 1, ended);
  assert.throws(() => add.run("claude:bad", T, T + 1, "paused"), /CHECK/);
  assert.throws(() => add.run("claude:bad", T, null, "finished"), /CHECK/, "an ending needs its time");
  // One open turn per session, one record per start and per turn id of the client's, and an ended turn never changes.
  const open = db.prepare("INSERT INTO turn_records (session, started_at) VALUES (?, ?)");
  open.run("claude:o", T);
  assert.throws(() => open.run("claude:o", T + 5000), /UNIQUE/);
  assert.throws(() => open.run("claude:e0", T), /UNIQUE/);
  assert.throws(() => db.prepare("UPDATE turn_records SET changes = 'recorded' WHERE session = 'claude:o'").run(), /CHECK/, "recorded names its row");
  db.prepare("UPDATE turn_records SET turn_id = 'turn-1' WHERE session = 'claude:o'").run();
  assert.throws(
    () =>
      db
        .prepare("INSERT INTO turn_records (session, started_at, ended_at, ended, closed_by, turn_id) VALUES ('claude:o', ?, ?, 'finished', 'log', 'turn-1')")
        .run(T - 9, T - 8),
    /UNIQUE/,
  );
  for (const change of [
    "ended = 'finished'",
    "ended_at = ended_at + 1",
    "started_at = 1",
    "closed_by = 'evidence'",
    "branch = 'x'",
    "commit_sha = 'x'",
    "session = 'x'",
    "turn_id = 'x'",
  ])
    assert.throws(() => db.prepare(`UPDATE turn_records SET ${change} WHERE session = 'claude:e4'`).run(), /An ended turn never changes/, change);
  // Where its file changes stand is the one thing written after a turn's end.
  db.prepare("UPDATE turn_records SET changes = 'pending' WHERE session = 'claude:e4'").run();
  db.prepare("UPDATE turn_records SET changes = 'recorded', changes_id = 3 WHERE session = 'claude:e4'").run();
  // A turn's claims are rows of their own, and go with it.
  const e4 = (db.prepare("SELECT id FROM turn_records WHERE session = 'claude:e4'").get() as any).id;
  db.prepare("INSERT INTO turn_record_claims (turn, claim, acquired_at) VALUES (?, 'c1', 1), (?, 'c2', 2)").run(e4, e4);
  db.prepare("DELETE FROM turn_records WHERE session = 'claude:e4'").run();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM turn_record_claims").get() as any).n, 0);
  db.close();
});

test("no column can hold a prompt or a reply, and a turn read from a real log stores none of its words", () => {
  const db = openDb(":memory:");
  assert.deepEqual(
    (db.prepare("PRAGMA table_info(turn_records)").all() as any[]).map((c) => c.name),
    ["id", "session", "started_at", "ended_at", "ended", "branch", "commit_sha", "changes", "changes_id", "closed_by", "idle_at", "turn_id"],
  );
  assert.deepEqual(
    (db.prepare("PRAGMA table_info(turn_record_claims)").all() as any[]).map((c) => c.name),
    ["turn", "claim", "acquired_at"],
  );
  const file = join(root, "claude", "projects", "words", "words-1.jsonl");
  mkdirSync(join(root, "claude", "projects", "words"), { recursive: true });
  const at = Date.now() - 5000;
  const line = (v: object) => JSON.stringify({ sessionId: "words-1", cwd: join(root, "nowhere"), ...v }) + "\n";
  writeFileSync(
    file,
    line({ type: "user", timestamp: iso(at), message: { role: "user", content: "PROMPTWORDS please fix the parser" } }) +
      line({
        type: "assistant",
        timestamp: iso(at + 1000),
        requestId: "r1",
        message: {
          id: "m1",
          role: "assistant",
          model: "claude-test",
          content: [{ type: "text", text: "REPLYWORDS done" }],
          usage: { input_tokens: 3, output_tokens: 4 },
        },
      }) +
      line({ type: "system", subtype: "turn_duration", timestamp: iso(at + 2000), durationMs: 2000 }),
  );
  const engine = new Engine(db, [claude]);
  const records = new TurnRecords(db);
  engine.on("turn", (e: any) => records.onTurn(e));
  engine.discover();
  engine.poll();
  const stored = rows(db);
  assert.equal(stored.length, 1, JSON.stringify(stored));
  assert.deepEqual([stored[0].session, stored[0].started_at, stored[0].ended_at, stored[0].ended], ["claude:words-1", at, at + 2000, "finished"]);
  assert.doesNotMatch(JSON.stringify(stored), /PROMPTWORDS|REPLYWORDS|parser|done/);
});

// --- What the logs say ---------------------------------------------------------------------------------------------

test("Claude Code's log: a duration is a finished turn, the stop notice a stopped one, a failed request an error or the plan's limit", () => {
  const path = join(root, "claude", "projects", "p", "c1.jsonl");
  const at = iso(T);
  const user = (content: unknown, extra: object = {}) => ({ type: "user", sessionId: "c1", timestamp: at, message: { role: "user", content }, ...extra });
  const failed = (error: string, status: number, extra: object = {}) => ({
    type: "assistant",
    sessionId: "c1",
    timestamp: at,
    isApiErrorMessage: true,
    error,
    apiErrorStatus: status,
    message: {
      role: "assistant",
      model: "<synthetic>",
      stop_reason: "stop_sequence",
      content: [{ type: "text", text: "x" }],
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    ...extra,
  });
  const duration = { type: "system", subtype: "turn_duration", sessionId: "c1", timestamp: at, durationMs: 900 };
  const one = (v: object) => marks(claude, [v], path).map((m) => [m.phase, m.ended]);

  assert.deepEqual(one(user("do the thing")), [["start", undefined]]);
  assert.deepEqual(one(duration), [["end", "finished"]]);
  // The client's own stop notice names the message it cut short. That, not its words, is what makes it one.
  const notice = (text: string, extra: object = {}) => user([{ type: "text", text }], extra);
  assert.deepEqual(one(notice("[Request interrupted by user]", { interruptedMessageId: "msg_1" })), [["end", "stopped"]]);
  assert.deepEqual(one(notice("[Request interrupted by user for tool use]", { interruptedMessageId: "msg_2" })), [["end", "stopped"]]);
  assert.deepEqual(one(failed("rate_limit", 429)), [["end", "usage-limit"]]);
  assert.deepEqual(one(failed("billing_error", 400)), [["end", "error"]]);

  // The same words in a prompt stop nothing: another agent quoting the notice, the user pasting it, a plugin's message.
  const quoted = "[Request interrupted by user] is what the log showed, what does it mean?";
  for (const origin of [{ kind: "peer" }, { kind: "human" }, { kind: "plugin", name: "x" }]) {
    assert.deepEqual(one(user(quoted, { origin })), [["start", undefined]], origin.kind);
    assert.deepEqual(one(user(quoted, { origin, isMeta: origin.kind === "peer" })), [["start", undefined]], origin.kind);
    assert.deepEqual(one(notice("[Request interrupted by user]", { origin })), [["start", undefined]], origin.kind);
  }
  assert.deepEqual(one(user(quoted, { promptSource: "typed" })), [["start", undefined]]);
  // Words alone, with nothing in the line to say who wrote them (an older client's notice looks like this): no
  // mark at all. Not `stopped`, and not a new turn either.
  assert.deepEqual(one(notice("[Request interrupted by user]")), []);
  assert.deepEqual(one(user(quoted)), []);

  // A background task's result continues the work: Claude Code starts that turn itself, marked as metadata or not.
  const done = "<task-notification><status>completed</status></task-notification>";
  assert.deepEqual(one(user(done, { origin: { kind: "task-notification" }, isMeta: true })), [["start", undefined]]);
  assert.deepEqual(one(user(done, { origin: { kind: "task-notification" } })), [["start", undefined]]);
  assert.deepEqual(one(user("a note Claude Code wrote", { isMeta: true })), [], "other metadata starts nothing");
  assert.deepEqual(one(user(done, { origin: { kind: "task-notification" }, isMeta: true, isSidechain: true })), []);
  // Not a turn's end: a tool's result, an ordinary reply, and anything a sub-agent wrote.
  assert.deepEqual(one(user([{ type: "tool_result", tool_use_id: "t", content: "ok" }])), []);
  assert.deepEqual(one({ ...failed("rate_limit", 429), isApiErrorMessage: undefined, error: undefined }), []);
  assert.deepEqual(one(failed("rate_limit", 429, { isSidechain: true })), []);
  assert.deepEqual(one({ ...duration, isSidechain: true }), []);
  assert.deepEqual(one(notice("[Request interrupted by user]", { interruptedMessageId: "msg_1", isSidechain: true })), []);
});

test("Codex's rollout: a completed task finished unless it carries an error, and an aborted turn gives its reason", () => {
  const path = join(root, "codex", "sessions", "rollout-x.jsonl");
  const head = { timestamp: iso(T), type: "session_meta", payload: { id: "thread-x", timestamp: iso(T), cwd: "C:\\work" } };
  const event = (payload: object) => ({ timestamp: iso(T + 1000), type: "event_msg", payload });
  const one = (payload: object) => marks(codex, [head, event(payload)], path).map((m) => [m.phase, m.ended]);

  assert.deepEqual(one({ type: "task_started", turn_id: "t1" }), [["start", undefined]]);
  assert.deepEqual(one({ type: "task_complete", turn_id: "t1", duration_ms: 5, last_agent_message: "x" }), [["end", "finished"]]);
  assert.deepEqual(one({ type: "task_complete", turn_id: "t1", error: { codex_error_info: "other", message: "x" } }), [["end", "error"]]);
  assert.deepEqual(one({ type: "task_complete", turn_id: "t1", error: { codex_error_info: "usage_limit_exceeded", message: "x" } }), [["end", "usage-limit"]]);
  assert.deepEqual(one({ type: "turn_aborted", turn_id: "t1", reason: "interrupted" }), [["end", "stopped"]]);
  // A reason this reader doesn't know says only that the turn ended.
  assert.deepEqual(one({ type: "turn_aborted", turn_id: "t1", reason: "replaced" }), [["end", undefined]]);
  // Codex's own turn id goes with every mark, and is left out where a rollout has none.
  const turns = (payloads: object[]) => marks(codex, [head, ...payloads.map(event)], path).map((m) => m.turn);
  assert.deepEqual(
    turns([
      { type: "task_started", turn_id: "t1" },
      { type: "task_complete", turn_id: "t1" },
      { type: "turn_aborted", turn_id: "t2", reason: "interrupted" },
    ]),
    ["t1", "t1", "t2"],
  );
  assert.deepEqual(turns([{ type: "task_started" }, { type: "task_complete", turn_id: 7 }]), [undefined, undefined]);
});

// --- Marks into records --------------------------------------------------------------------------------------------

test("a turn is saved when it starts, and closed with the log's time and each ending the log can give", () => {
  const db = openDb(":memory:");
  const { records } = recorder(db);
  records.onTurn(mark("s1", "start", T + 10));
  assert.deepEqual(lastTurn(db, "claude:s1"), {
    id: 1,
    session: "claude:s1",
    startedAt: T + 10,
    endedAt: null,
    ended: null,
    claims: [],
    branch: null,
    commit: null,
    changes: "none",
    changesId: null,
  });
  records.onTurn(mark("s1", "end", T + 900, "finished"));
  assert.deepEqual([lastTurn(db, "claude:s1")?.endedAt, lastTurn(db, "claude:s1")?.ended], [T + 900, "finished"]);

  for (const [n, ended] of (["stopped", "error", "usage-limit"] as const).entries()) {
    records.onTurn(mark("s1", "start", T + (n + 1) * MIN));
    records.onTurn(mark("s1", "end", T + (n + 1) * MIN + 500, ended));
    assert.deepEqual([lastTurn(db, "claude:s1")?.endedAt, lastTurn(db, "claude:s1")?.ended], [T + (n + 1) * MIN + 500, ended]);
  }
  // A log that only says the turn ended: how is unknown.
  records.onTurn(mark("s1", "start", T + 10 * MIN));
  records.onTurn(mark("s1", "end", T + 11 * MIN));
  assert.equal(lastTurn(db, "claude:s1")?.ended, "unknown");
  assert.equal(lastTurn(db, "claude:none"), null);
});

test("repeated log marks change nothing: a start or end read again, a prompt in parts, a second end, a whole log read twice", () => {
  const db = openDb(":memory:");
  const { records } = recorder(db);
  const log = [
    mark("s1", "start", T),
    mark("s1", "start", T), // the same line again
    mark("s1", "start", T + 800), // the same prompt, in parts
    mark("s1", "end", T + 5000, "usage-limit"),
    mark("s1", "end", T + 5000, "usage-limit"),
    mark("s1", "end", T + 5100, "finished"), // Claude Code's duration after its failure notice
    mark("s1", "start", T + MIN),
    mark("s1", "end", T + MIN + 300, "finished"),
  ];
  for (const m of log) records.onTurn(m);
  const first = rows(db);
  assert.deepEqual(
    first.map((r) => [r.started_at, r.ended_at, r.ended]),
    [
      [T, T + 5000, "usage-limit"],
      [T + MIN, T + MIN + 300, "finished"],
    ],
  );
  // The file was rewritten and the engine reads it from the top: no new rows, no changed rows.
  for (const m of log) records.onTurn(m);
  assert.deepEqual(rows(db), first);
  // An end with nothing open, and one dated before its turn began, are not this turn's.
  records.onTurn(mark("s2", "end", T, "finished"));
  records.onTurn(mark("s3", "start", T + 1000));
  records.onTurn(mark("s3", "end", T + 500, "finished"));
  assert.equal(lastTurn(db, "claude:s2"), null);
  assert.equal(lastTurn(db, "claude:s3")?.ended, null);
});

test("a log read again from its top makes no second turn and no second file-change row, with nothing after it to hide behind", async () => {
  const m = measured("ws-replay");
  const t = Date.now();
  const log = [
    ["start", t],
    ["start", t + 800], // the same prompt, in parts
    ["end", t + 5000, "finished"],
  ] as const;
  for (const [phase, at, ended] of log) {
    m.both(phase, at, ended);
    await m.tracker.settled();
  }
  const first = rows(m.db);
  assert.deepEqual(
    first.map((r) => [r.started_at, r.ended_at, r.ended]),
    [[t, t + 5000, "finished"]],
  );
  assert.equal(turnChangesOf(m.db, "claude:s1").length, 1);
  for (let again = 0; again < 2; again++) {
    for (const [phase, at, ended] of log) {
      m.both(phase, at, ended);
      await m.tracker.settled();
    }
  }
  assert.deepEqual(rows(m.db), first);
  assert.equal(turnChangesOf(m.db, "claude:s1").length, 1);
});

test("the client's own turn id tells turns apart: two Codex tasks a second apart are two turns, and each end is its own turn's", async () => {
  const m = measured("ws-ids");
  const t = Date.now();
  m.both("start", t, undefined, "turn-1");
  m.both("start", t + 1000, undefined, "turn-2"); // no end for the first: it ended by here
  m.both("end", t + 1500, "stopped", "turn-1"); // the first one's end, written late: not the open turn's
  m.both("end", t + 4000, "finished", "turn-2");
  await m.tracker.settled();
  const two = rows(m.db).map((r) => [r.turn_id, r.started_at, r.ended_at, r.ended]);
  assert.deepEqual(two, [
    ["turn-1", t, t + 1000, "unknown"],
    ["turn-2", t + 1000, t + 4000, "finished"],
  ]);
  // Each turn has its own file-change row.
  assert.deepEqual(
    turnChangesOf(m.db, "claude:s1").map((c) => [c.turnAt, c.endAt]),
    [
      [t, t + 1000],
      [t + 1000, t + 4000],
    ],
  );
  // Read again, in any order: the ids say these turns are recorded.
  m.both("start", t + 1000, undefined, "turn-2");
  m.both("start", t, undefined, "turn-1");
  m.both("end", t + 4000, "finished", "turn-2");
  m.both("start", t + 2000, undefined, "turn-2"); // even at another time
  assert.deepEqual(
    rows(m.db).map((r) => [r.turn_id, r.started_at, r.ended_at, r.ended]),
    two,
  );
  // A log without ids keeps the old rule: a second start within two seconds is the same prompt in parts.
  const plain = measured("ws-no-ids");
  plain.both("start", t);
  plain.both("start", t + 1000);
  plain.both("end", t + 4000, "finished");
  await plain.tracker.settled();
  assert.deepEqual(
    rows(plain.db).map((r) => [r.started_at, r.ended_at, r.ended]),
    [[t, t + 4000, "finished"]],
  );
});

test("an end read again never closes the turn after it, even when that turn began the instant the first ended", () => {
  const db = openDb(":memory:");
  const { records } = recorder(db);
  const first = [mark("s1", "start", T), mark("s1", "end", T + 1000, "finished")];
  for (const m of first) records.onTurn(m);
  records.onTurn(mark("s1", "start", T + 1000)); // the next prompt, in the same millisecond
  // The log is read again from its top while the second turn runs.
  for (const m of first) assert.deepEqual(records.onTurn(m), []);
  assert.deepEqual(records.onTurn(mark("s1", "start", T + 1000)), []);
  assert.equal(lastTurn(db, "claude:s1")?.ended, null, "the second turn is still open");
  // Its own end, when it comes, is its own.
  records.onTurn(mark("s1", "end", T + 3000, "usage-limit"));
  assert.deepEqual(
    rows(db).map((r) => [r.started_at, r.ended_at, r.ended]),
    [
      [T, T + 1000, "finished"],
      [T + 1000, T + 3000, "usage-limit"],
    ],
  );
  // A turn that the next start closed left no end mark of its own: an end at that moment is the open turn's.
  records.onTurn(mark("s2", "start", T));
  records.onTurn(mark("s2", "start", T + 5000));
  records.onTurn(mark("s2", "end", T + 5000, "error"));
  assert.deepEqual([lastTurn(db, "claude:s2")?.startedAt, lastTurn(db, "claude:s2")?.ended], [T + 5000, "error"]);
});

test("two turn ids are two turns even when they begin in the same millisecond", async () => {
  const m = measured("ws-same-ms");
  const t = Date.now();
  m.both("start", t, undefined, "turn-1");
  m.both("start", t, undefined, "turn-2");
  await m.tracker.settled();
  writeFileSync(m.file!, "one\ntwo\n");
  m.both("end", t + 2000, "finished", "turn-2");
  await m.tracker.settled();
  assert.deepEqual(
    rows(m.db).map((r) => [r.turn_id, r.started_at, r.ended_at, r.ended, r.changes]),
    [
      ["turn-1", t, t, "unknown", "none"],
      ["turn-2", t, t + 2000, "finished", "recorded"],
    ],
  );
  // The one file-change row is the second turn's, and only its record names it.
  const changes = m.db.prepare("SELECT id, turn_at, end_at FROM turn_changes").all() as any[];
  assert.deepEqual(
    changes.map((c) => [c.turn_at, c.end_at]),
    [[t, t + 2000]],
  );
  assert.deepEqual(
    rows(m.db).map((r) => r.changes_id),
    [null, changes[0].id],
  );
  assert.equal(lastTurn(m.db, "claude:s1")?.id, 2, "the later of two turns with one start is the last");
  // Read again: both are recorded.
  m.both("start", t, undefined, "turn-1");
  m.both("start", t, undefined, "turn-2");
  assert.equal(rows(m.db).length, 2);
  // Without ids, a second start at the same instant is the same mark read again.
  const plain = recorder(openDb(":memory:"));
  assert.equal(plain.records.onTurn(mark("s1", "start", T)).length, 1);
  assert.deepEqual(plain.records.onTurn(mark("s1", "start", T)), []);
});

test("a mark with no time of its own makes no record, however often it is read and whatever the clock says", () => {
  const db = openDb(":memory:");
  const { records, clock } = recorder(db);
  const timeless = (phase: "start" | "end") => ({ agent: "claude", sessionId: "s1", phase, ...(phase === "end" && { ended: "finished" as const }) });
  for (let read = 0; read < 3; read++) {
    assert.deepEqual(records.onTurn(timeless("start")), []);
    assert.deepEqual(records.onTurn(timeless("end")), []);
    clock.t += 10 * MIN;
  }
  assert.deepEqual(rows(db), []);
  // An end with no time doesn't close a turn either: it can't be told from an earlier turn's end read again.
  records.onTurn(mark("s1", "start", clock.t));
  assert.deepEqual(records.onTurn(timeless("end")), []);
  assert.equal(lastTurn(db, "claude:s1")?.ended, null);
});

test("a new turn with the last one still open closes the last there, manner unknown", () => {
  const db = openDb(":memory:");
  const { records } = recorder(db);
  records.onTurn(mark("s1", "start", T));
  records.onTurn(mark("s1", "start", T + 3 * MIN));
  assert.deepEqual(
    rows(db).map((r) => [r.started_at, r.ended_at, r.ended, r.closed_by]),
    [
      [T, T + 3 * MIN, "unknown", "next-start"],
      [T + 3 * MIN, null, null, null],
    ],
  );
});

// --- A stopped engine ----------------------------------------------------------------------------------------------

/** A Claude Code log on disk, and an engine over a ledger file: stopping it is closing the ledger. */
function claudeLog(name: string) {
  const dir = join(root, "claude", "projects", name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.jsonl`);
  writeFileSync(file, "");
  const write = (v: object) => appendFileSync(file, JSON.stringify({ sessionId: name, ...v }) + "\n");
  return {
    file,
    prompt: (at: number) => write({ type: "user", timestamp: iso(at), message: { role: "user", content: "go" } }),
    duration: (at: number) => write({ type: "system", subtype: "turn_duration", timestamp: iso(at), durationMs: 1 }),
    notification: (at: number) =>
      write({
        type: "user",
        timestamp: iso(at),
        isMeta: true,
        origin: { kind: "task-notification" },
        message: { role: "user", content: "<task-notification><status>completed</status></task-notification>" },
      }),
    limit: (at: number) =>
      write({
        type: "assistant",
        timestamp: iso(at),
        isApiErrorMessage: true,
        error: "rate_limit",
        apiErrorStatus: 429,
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "x" }], usage: { input_tokens: 0, output_tokens: 0 } },
      }),
  };
}
function run(ledger: string, since: number, evidence?: (session: string) => TurnEvidence) {
  const db = openDb(ledger);
  const clock = { t: since };
  const engine = new Engine(db, [claude]);
  const records = new TurnRecords(db, { since, now: () => clock.t, evidence });
  engine.on("turn", (e: any) => records.onTurn(e));
  const read = () => {
    engine.discover();
    engine.poll();
  };
  return { db, clock, records, read };
}

test("engine killed mid-turn, and the turn finished while it was down: the log's end mark, read as history, closes it with the log's time", () => {
  const log = claudeLog("down-finished");
  const ledger = join(root, "down-finished.db");
  const first = run(ledger, T);
  log.prompt(T + 1000);
  first.read();
  assert.deepEqual([lastTurn(first.db, "claude:down-finished")?.startedAt, lastTurn(first.db, "claude:down-finished")?.ended], [T + 1000, null]);
  first.db.close(); // the engine is gone, with the turn open

  log.duration(T + 5 * MIN);
  const again = run(ledger, T + 60 * MIN, () => "gone");
  // Before the log is read the record is as the first engine left it: open, not guessed at.
  assert.equal(lastTurn(again.db, "claude:down-finished")?.ended, null);
  again.read();
  const turn = lastTurn(again.db, "claude:down-finished");
  assert.deepEqual([turn?.startedAt, turn?.endedAt, turn?.ended], [T + 1000, T + 5 * MIN, "finished"]);
  assert.equal(rows(again.db).filter((r) => r.session === "claude:down-finished").length, 1, "the same record, not a second one");
  again.db.close();
});

test("a background task's result after a finished turn is a turn of its own, as the plan reader already takes it", () => {
  const log = claudeLog("continued");
  const live = run(join(root, "continued.db"), T);
  log.prompt(T + 1000);
  log.duration(T + 5000);
  log.notification(T + 60_000);
  live.read();
  log.duration(T + 90_000);
  live.read();
  assert.deepEqual(
    rows(live.db)
      .filter((r) => r.session === "claude:continued")
      .map((r) => [r.started_at, r.ended_at, r.ended]),
    [
      [T + 1000, T + 5000, "finished"],
      [T + 60_000, T + 90_000, "finished"],
    ],
  );
  live.db.close();
});

test("engine killed mid-turn, and the plan's limit ended the turn while it was down", () => {
  const log = claudeLog("down-limit");
  const ledger = join(root, "down-limit.db");
  const first = run(ledger, T);
  log.prompt(T + 1000);
  first.read();
  first.db.close();
  log.limit(T + 2 * MIN);
  const again = run(ledger, T + 60 * MIN);
  again.read();
  const turn = lastTurn(again.db, "claude:down-limit");
  assert.deepEqual([turn?.endedAt, turn?.ended], [T + 2 * MIN, "usage-limit"]);
  again.db.close();
});

test("engine killed mid-turn with nothing more in the log: interrupted only once the process is known gone; unknown stays open", async () => {
  const log = claudeLog("down-open");
  const ledger = join(root, "down-open.db");
  const first = run(ledger, T);
  log.prompt(T + 1000);
  first.read();
  first.db.close();

  let says: TurnEvidence = "unknown";
  const again = run(ledger, T + 60 * MIN, () => says);
  again.read();
  const open = () => lastTurn(again.db, "claude:down-open");
  // The evidence couldn't be had: however long, and however often asked, nothing is concluded.
  for (let n = 0; n < 4; n++) {
    again.clock.t += 45 * MIN;
    assert.deepEqual(await again.records.reconcile(), []);
  }
  assert.equal(open()?.ended, null);
  // The session is there and working: the turn survived the engine.
  says = "busy";
  for (let n = 0; n < 3; n++) assert.deepEqual(await again.records.reconcile(), []);
  assert.equal(open()?.ended, null);
  // Its process is gone: seen once it waits, seen again it is interrupted.
  says = "gone";
  assert.deepEqual(await again.records.reconcile(), []);
  assert.equal(open()?.ended, null);
  const closed = await again.records.reconcile();
  assert.deepEqual(
    closed.map((t) => [t.session, t.ended]),
    [["claude:down-open", "interrupted"]],
  );
  const turn = open();
  assert.equal(turn?.ended, "interrupted");
  assert.ok(turn!.endedAt! >= T + 1000 && turn!.endedAt! <= again.clock.t, "ended between its start and now");
  // Interrupted is final: a mark that turns up later doesn't rewrite it.
  log.duration(T + 5 * MIN);
  again.read();
  assert.deepEqual([open()?.ended, open()?.endedAt], ["interrupted", turn!.endedAt]);
  assert.deepEqual(await again.records.reconcile(), []);
  again.db.close();
});

test("the log speaks first: a process found gone doesn't close a turn whose log has lines the engine hasn't read", async () => {
  const log = claudeLog("unread");
  const ledger = join(root, "unread.db");
  const live = run(ledger, T, () => "gone");
  log.prompt(T + 1000);
  live.read();
  live.clock.t = T + 5 * MIN;
  assert.deepEqual(await live.records.reconcile(), []); // first sight
  log.duration(T + 2 * MIN); // written, not read yet
  assert.deepEqual(await live.records.reconcile(), []);
  assert.deepEqual(await live.records.reconcile(), []);
  assert.equal(lastTurn(live.db, "claude:unread")?.ended, null);
  live.read();
  assert.equal(lastTurn(live.db, "claude:unread")?.ended, "finished");
  live.db.close();
});

test("an end the engine hasn't consumed is not taken as read: a last line with no newline keeps the turn open, a torn one doesn't", async () => {
  const log = claudeLog("no-newline");
  const live = run(join(root, "no-newline.db"), T, () => "gone");
  log.prompt(T + 1000);
  live.read();
  // The turn's end is written whole, but its newline hasn't come: the engine takes a line only with one.
  appendFileSync(log.file, JSON.stringify({ sessionId: "no-newline", type: "system", subtype: "turn_duration", timestamp: iso(T + 2 * MIN), durationMs: 1 }));
  live.read();
  const file = live.db.prepare("SELECT offset, size FROM files WHERE path = ?").get(log.file) as any;
  assert.ok(file.offset < file.size, "the engine recorded the file's size, and consumed less");
  live.clock.t = T + 5 * MIN;
  for (let n = 0; n < 4; n++) assert.deepEqual(await live.records.reconcile(), []);
  assert.equal(lastTurn(live.db, "claude:no-newline")?.ended, null, "not interrupted: its end is waiting in the log");
  appendFileSync(log.file, "\n");
  live.read();
  const turn = lastTurn(live.db, "claude:no-newline");
  assert.deepEqual([turn?.ended, turn?.endedAt], ["finished", T + 2 * MIN]);

  // A writer killed mid-line leaves a torn last line. It holds no mark and never will: the log is read.
  const torn = claudeLog("torn");
  torn.prompt(T + 1000);
  appendFileSync(torn.file, '{"sessionId":"torn","type":"system","subtype":"turn_dur');
  live.read();
  await live.records.reconcile();
  const closed = await live.records.reconcile();
  assert.deepEqual(
    closed.map((t) => [t.session, t.ended]),
    [["claude:torn", "interrupted"]],
  );
  live.db.close();
});

test("one session that can't be looked at doesn't stop the others: an unreadable log, a write that fails", async () => {
  const db = openDb(":memory:");
  const { records, clock, says } = recorder(db);
  // A compressed log that can't be decoded: looking at what the engine consumed of it throws.
  const bad = join(root, "unreadable.jsonl.zst");
  writeFileSync(bad, "not a compressed log");
  const st = statSync(bad);
  db.prepare("INSERT INTO files (path, agent, offset, size, mtime) VALUES (?, 'claude', 0, ?, ?)").run(bad, st.size, st.mtimeMs);
  db.prepare("INSERT INTO sessions (key, agent, session_id, file) VALUES ('claude:bad', 'claude', 'bad', ?)").run(bad);
  logged(db, "good", "held");
  for (const id of ["bad", "good", "held"]) {
    records.onTurn(mark(id, "start", T));
    says.set(`claude:${id}`, "gone");
  }
  // A turn whose end can't be written whole: its claims can't be stored (stands in for the engine stopping there).
  db.prepare(
    `INSERT INTO work_claims (id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
     VALUES ('c-held', 'task-held', 'p', 'claude:held', 'claude', '{}', 'corroborated', 'owner-approved', 'active', 'in_progress', ?, ?)`,
  ).run(T, T);
  db.exec("CREATE TRIGGER stop_between BEFORE INSERT ON turn_record_claims BEGIN SELECT RAISE(ABORT, 'stopped here'); END");
  clock.t = T + MIN;
  assert.deepEqual(await records.reconcile(), []);
  const closed = await records.reconcile();
  assert.deepEqual(
    closed.map((t) => [t.session, t.ended]),
    [["claude:good", "interrupted"]],
    "the session between the two that failed is closed in the same pass",
  );
  assert.equal(lastTurn(db, "claude:bad")?.ended, null);
  // The ending and the claims are one write: with the claims not stored, the turn has not ended.
  assert.deepEqual([lastTurn(db, "claude:held")?.ended, rows(db).find((r) => r.session === "claude:held")?.closed_by], [null, null]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM turn_record_claims").get() as any).n, 0);
  // The same for an end the log marks: nothing of it is written.
  assert.throws(() => records.onTurn(mark("held", "end", T + 2 * MIN, "finished")), /stopped here/);
  assert.equal(lastTurn(db, "claude:held")?.ended, null);

  // After a restart the turn is found again, and ends with its claims.
  db.exec("DROP TRIGGER stop_between");
  const again = recorder(db, T + 10 * MIN);
  again.says.set("claude:held", "gone");
  again.clock.t = T + 11 * MIN;
  await again.records.reconcile();
  const [held] = await again.records.reconcile();
  assert.deepEqual([held.session, held.ended, held.claims], ["claude:held", "interrupted", ["c-held"]]);
});

// --- An agent that stops -------------------------------------------------------------------------------------------

test("agent killed mid-turn: interrupted soon after its process is gone, with no wait on a timer", async () => {
  const db = openDb(":memory:");
  const { records, clock, says } = recorder(db);
  logged(db, "s1");
  records.onTurn(mark("s1", "start", T));
  says.set("claude:s1", "busy");
  clock.t = T + 20_000;
  assert.deepEqual(await records.reconcile(), []);
  // A long quiet turn is still a turn.
  clock.t = T + 3 * 60 * MIN;
  assert.deepEqual(await records.reconcile(), []);
  assert.equal(lastTurn(db, "claude:s1")?.ended, null);
  // The process goes. Two looks, twenty seconds apart as main.ts runs them, and it is closed.
  says.set("claude:s1", "gone");
  clock.t += 20_000;
  assert.deepEqual(await records.reconcile(), []);
  clock.t += 20_000;
  const [closed] = await records.reconcile();
  assert.deepEqual([closed.session, closed.ended, closed.endedAt], ["claude:s1", "interrupted", clock.t]);
  assert.equal(rows(db)[0].closed_by, "evidence");
});

test("evidence is never stretched: a young turn, a failed check, one sighting, and a log that moved between sightings close nothing", async () => {
  const db = openDb(":memory:");
  const { records, clock, says } = recorder(db);
  const ended = (id: string) => lastTurn(db, `claude:${id}`)?.ended;
  logged(db, "young", "flaky");

  // A session with no log the engine reads: nothing says its log was read to the end, so nothing is concluded.
  records.onTurn(mark("nolog", "start", T - MIN));
  says.set("claude:nolog", "gone");
  for (let n = 0; n < 3; n++) assert.deepEqual(await records.reconcile(), []);
  assert.equal(ended("nolog"), null);
  says.set("claude:nolog", "busy");
  // Nor for one whose log is no longer where it was: it may have been moved, and be read again from there.
  db.prepare("INSERT INTO files (path, agent, offset, size, mtime) VALUES (?, 'claude', 9, 9, 1)").run(join(root, "moved-away.jsonl"));
  db.prepare("INSERT INTO sessions (key, agent, session_id, file) VALUES ('claude:moved', 'claude', 'moved', ?)").run(join(root, "moved-away.jsonl"));
  records.onTurn(mark("moved", "start", T - MIN));
  says.set("claude:moved", "gone");
  for (let n = 0; n < 3; n++) assert.deepEqual(await records.reconcile(), []);
  assert.equal(ended("moved"), null);
  says.set("claude:moved", "busy");

  // A turn that began seconds ago: the runtime may not show it yet.
  records.onTurn(mark("young", "start", T));
  says.set("claude:young", "gone");
  clock.t = T + 5000;
  await records.reconcile();
  await records.reconcile();
  assert.equal(ended("young"), null);

  // The check itself failing is not evidence, and breaks a run of sightings.
  records.onTurn(mark("flaky", "start", T));
  clock.t = T + MIN;
  says.set("claude:young", "busy");
  says.set("claude:flaky", "gone");
  await records.reconcile();
  says.set("claude:flaky", new Error("lookup failed"));
  await records.reconcile();
  says.set("claude:flaky", "gone");
  assert.deepEqual(await records.reconcile(), []);
  assert.equal(ended("flaky"), null);
  says.set("claude:flaky", "busy");

  // A log that grew between two sightings (and was read): something is still writing it.
  const file = join(root, "moving.jsonl");
  writeFileSync(file, "one\n");
  const sync = () => {
    const st = statSync(file);
    db.prepare("INSERT OR REPLACE INTO files (path, agent, offset, size, mtime) VALUES (?, 'claude', ?, ?, ?)").run(file, st.size, st.size, st.mtimeMs);
  };
  db.prepare("INSERT INTO sessions (key, agent, session_id, file, updated_at) VALUES ('claude:moving', 'claude', 'moving', ?, ?)").run(file, T);
  sync();
  records.onTurn(mark("moving", "start", T));
  says.set("claude:moving", "gone");
  await records.reconcile();
  appendFileSync(file, "two, a longer line\n");
  sync();
  assert.deepEqual(await records.reconcile(), []);
  assert.equal(ended("moving"), null);
  // Unmoved since the last look: now it is closed, at the moment that was established, not at its log's last line.
  clock.t = T + 5 * MIN;
  const [closed] = await records.reconcile();
  assert.deepEqual([closed.session, closed.ended, closed.endedAt], ["claude:moving", "interrupted", T + 5 * MIN]);
});

test("a turn the runtime showed as over, whose process went later, ended some way the log didn't say: unknown, not interrupted", async () => {
  const db = openDb(":memory:");
  const { records, clock, says } = recorder(db);
  logged(db, "s1", "s2");
  records.onTurn(mark("s1", "start", T));
  says.set("claude:s1", "idle");
  clock.t = T + MIN;
  await records.reconcile();
  clock.t = T + 2 * MIN;
  assert.deepEqual(await records.reconcile(), []);
  // Idle alone closes nothing, however long.
  clock.t = T + 60 * MIN;
  assert.deepEqual(await records.reconcile(), []);
  assert.equal(lastTurn(db, "claude:s1")?.ended, null);
  says.set("claude:s1", "gone");
  await records.reconcile();
  clock.t = T + 61 * MIN;
  const [closed] = await records.reconcile();
  assert.deepEqual([closed.ended, closed.endedAt], ["unknown", T + 61 * MIN]);

  // Seen idle, then busy again: the turn went on, so a process that goes after that cut it off.
  records.onTurn(mark("s2", "start", T));
  says.set("claude:s2", "idle");
  await records.reconcile();
  await records.reconcile();
  says.set("claude:s2", "busy");
  await records.reconcile();
  says.set("claude:s2", "gone");
  await records.reconcile();
  const [cut] = await records.reconcile();
  assert.deepEqual([cut.session, cut.ended], ["claude:s2", "interrupted"]);
});

test("Claude Code and Codex give the evidence from what they already keep: the session registry, and the thread's lock with its rollout", async () => {
  const p = (status: string) => ({ sessionId: "x", pid: 1, status }) as any;
  const view = {
    live: new Map([
      ["run", p("running")],
      ["ask", p("waiting")],
      ["rest", p("idle")],
    ]),
    unavailable: new Map([["unchecked", { pid: 2, reason: "x", retryAfterMs: 1 }]]),
  };
  const whole = claudeTurnEvidence(() => view);
  assert.deepEqual(await Promise.all(["run", "ask", "rest", "unchecked", "left"].map((id) => whole(id))), ["busy", "busy", "idle", "unknown", "gone"]);
  // A registry that couldn't be read whole: a session's absence proves nothing.
  assert.equal(await claudeTurnEvidence(() => ({ ...view, incomplete: true }))("left"), "unknown");

  const db = openDb(":memory:");
  const thread = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
  db.prepare("INSERT INTO sessions (key, agent, session_id, file) VALUES (?, 'codex', ?, 'rollout.jsonl')").run(`codex:${thread}`, thread);
  let held: boolean | "unknown" = true;
  let open: boolean | null = true;
  const codexSays = (id = thread) => codexIntegration(db, { threadOpen: () => held, turnOpen: () => open }).turnEvidence!(id);
  assert.equal(codexSays(), "busy");
  open = false;
  assert.equal(codexSays(), "idle");
  open = null;
  assert.equal(codexSays(), "unknown");
  held = "unknown";
  assert.equal(codexSays(), "unknown");
  held = false;
  assert.equal(codexSays(), "gone");
  assert.equal(codexSays("not-a-thread"), "unknown");
});

// --- Where the turn ran --------------------------------------------------------------------------------------------

const SHA1 = "1111111111111111111111111111111111111111";
const SHA2 = "2222222222222222222222222222222222222222";

/** A checkout made by hand, as git lays it out: no git is run. */
function checkout(name: string, head: string, refs: Record<string, string> = {}, packed = "") {
  const dir = join(root, name);
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), head + "\n");
  for (const [ref, sha] of Object.entries(refs)) {
    mkdirSync(join(dir, ".git", ref, ".."), { recursive: true });
    writeFileSync(join(dir, ".git", ref), sha + "\n");
  }
  if (packed) writeFileSync(join(dir, ".git", "packed-refs"), packed);
  return dir;
}

test("a checkout's branch and commit are read from git's own files, and what can't be read is null", () => {
  const plain = checkout("co-plain", "ref: refs/heads/feature/x", { "refs/heads/feature/x": SHA1 });
  mkdirSync(join(plain, "src", "deep"), { recursive: true });
  assert.deepEqual(checkoutHead(plain), { branch: "feature/x", commit: SHA1 });
  assert.deepEqual(checkoutHead(join(plain, "src", "deep")), { branch: "feature/x", commit: SHA1 }, "from a folder inside it");

  const packed = checkout(
    "co-packed",
    "ref: refs/heads/main",
    {},
    `# pack-refs with: peeled fully-peeled sorted\n${SHA1} refs/heads/other\n${SHA2} refs/heads/main\n`,
  );
  assert.deepEqual(checkoutHead(packed), { branch: "main", commit: SHA2 });

  assert.deepEqual(checkoutHead(checkout("co-detached", SHA2)), { branch: null, commit: SHA2 });
  assert.deepEqual(checkoutHead(checkout("co-unborn", "ref: refs/heads/new")), { branch: "new", commit: null });
  assert.deepEqual(checkoutHead(checkout("co-odd", "ref: refs/heads/../../outside")), { branch: null, commit: null });
  assert.deepEqual(checkoutHead(null), { branch: null, commit: null });

  // A linked worktree: its .git is a file, its head is its own, its refs are the main checkout's.
  const main = checkout("co-main", "ref: refs/heads/main", { "refs/heads/main": SHA1, "refs/heads/side": SHA2 });
  const admin = join(main, ".git", "worktrees", "side");
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/side\n");
  writeFileSync(join(admin, "commondir"), "../..\n");
  const linked = join(root, "co-linked");
  mkdirSync(linked);
  writeFileSync(join(linked, ".git"), `gitdir: ${admin}\n`);
  assert.deepEqual(checkoutHead(linked), { branch: "side", commit: SHA2 });
});

test("a turn names every claim its session held while it ran, oldest first, by the claims' own times, however many", async () => {
  const db = openDb(":memory:");
  const claim = db.prepare(
    `INSERT INTO work_claims (id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at, ended_at)
     VALUES (?, ?, 'p', ?, 'claude', '{}', 'corroborated', 'owner-approved', ?, 'in_progress', ?, ?, ?)`,
  );
  const held = (id: string, session: string, from: number, to: number | null = null) =>
    claim.run(id, `task-${id}`, session, to === null ? "active" : "released", from, from, to);
  held("c-before", "claude:s1", T - 20 * MIN, T - 10 * MIN); // ended before the turn
  held("c-second", "claude:s1", T - 3 * MIN);
  held("c-first", "claude:s1", T - 5 * MIN);
  held("c-other", "claude:s2", T - 5 * MIN); // another session's
  const { records, clock, says } = recorder(db, T);
  const claims = (id = "s1") => lastTurn(db, `claude:${id}`)?.claims;

  records.onTurn(mark("s1", "start", T));
  records.onTurn(mark("none", "start", T));
  assert.deepEqual(claims(), ["c-first", "c-second"]);
  assert.deepEqual(claims("none"), []);
  // During the turn one claim is released and another taken: an open turn already shows both.
  db.prepare("UPDATE work_claims SET state = 'released', ended_at = ? WHERE id = 'c-first'").run(T + 2 * MIN);
  held("c-during", "claude:s1", T + 3 * MIN);
  assert.deepEqual(claims(), ["c-first", "c-second", "c-during"]);
  // One more is taken after the turn: it isn't this turn's.
  records.onTurn(mark("s1", "end", T + 5 * MIN, "finished"));
  held("c-after", "claude:s1", T + 9 * MIN);
  assert.deepEqual(claims(), ["c-first", "c-second", "c-during"]);
  assert.deepEqual(
    (db.prepare("SELECT claim FROM turn_record_claims ORDER BY acquired_at").all() as any[]).map((r) => r.claim),
    ["c-first", "c-second", "c-during"],
    "stored with the ended turn",
  );

  // A turn read as history is told the same way: the claims are dated, so nothing is guessed from today.
  records.onTurn(mark("s2", "start", T - 30 * MIN));
  assert.deepEqual(claims("s2"), ["c-other"], "an open turn: every claim since its start");
  records.onTurn(mark("s2", "end", T - 6 * MIN, "finished"));
  assert.deepEqual(claims("s2"), [], "it ended before the claim began");

  // Every claim, with no cut: a session may hold 50 at once (src/working-claims.ts), and more can come and go.
  const many = Array.from({ length: 60 }, (_, n) => `many-${String(n).padStart(2, "0")}`);
  many.forEach((id, n) => void held(id, "claude:many", T + n, n < 50 ? null : T + MIN));
  records.onTurn(mark("many", "start", T + 100));
  assert.deepEqual(claims("many"), many);
  records.onTurn(mark("many", "end", T + 2 * MIN, "finished"));
  assert.deepEqual(claims("many"), many);

  // A claim taken during a quiet tool call, after the log's last line, by a session that then dies: the turn is
  // not ended before the evidence showed it, so the claim is inside it and a reader asking about that claim's
  // time finds the turn.
  logged(db, "quiet");
  db.prepare("UPDATE sessions SET updated_at = ? WHERE key = 'claude:quiet'").run(T + 10 * MIN); // its log's last line
  records.onTurn(mark("quiet", "start", T + 10 * MIN));
  held("c-quiet", "claude:quiet", T + 30 * MIN);
  says.set("claude:quiet", "gone");
  clock.t = T + 40 * MIN;
  await records.reconcile();
  clock.t = T + 41 * MIN;
  const [dead] = await records.reconcile();
  assert.deepEqual([dead.ended, dead.endedAt, dead.claims], ["interrupted", T + 41 * MIN, ["c-quiet"]]);
  assert.deepEqual(
    turnsBetween(db, "claude:quiet", T + 30 * MIN, T + 35 * MIN).map((t) => [t.startedAt, t.claims]),
    [[T + 10 * MIN, ["c-quiet"]]],
  );
});

test("a live turn shows its checkout's branch and commit from its start, and ends with them as it left them", () => {
  const db = openDb(":memory:");
  const ws = checkout("co-turn", "ref: refs/heads/team/work", { "refs/heads/team/work": SHA1 });
  const session = db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES (?, 'claude', ?, ?)");
  for (const id of ["live", "past", "down"]) session.run(`claude:${id}`, id, ws);
  const where = (id: string) => [lastTurn(db, `claude:${id}`)?.branch, lastTurn(db, `claude:${id}`)?.commit];
  const { records } = recorder(db, T);

  records.onTurn(mark("live", "start", T + 1000));
  records.onTurn(mark("down", "start", T + 1000));
  assert.deepEqual(where("live"), ["team/work", SHA1]);
  // The turn commits: the branch's ref moves.
  writeFileSync(join(ws, ".git", "refs", "heads", "team", "work"), SHA2 + "\n");
  records.onTurn(mark("live", "end", T + 5000, "finished"));
  assert.deepEqual(where("live"), ["team/work", SHA2]);

  // A turn read as history ran before this engine could look: today's checkout isn't its.
  records.onTurn(mark("past", "start", T - 10 * MIN));
  records.onTurn(mark("past", "end", T - 9 * MIN, "finished"));
  assert.deepEqual(where("past"), [null, null]);

  // An end read as history (the turn ended while the engine was down): the checkout may have moved since, so
  // what it was at the turn's end is not known, and today's is not written in its place.
  assert.deepEqual(where("down"), ["team/work", SHA1], "open: as it was at the start");
  const later = new TurnRecords(db, { since: T + 60 * MIN, now: () => T + 60 * MIN });
  later.onTurn(mark("down", "end", T + 2 * MIN, "finished"));
  assert.deepEqual([lastTurn(db, "claude:down")?.ended, ...where("down")], ["finished", null, null]);

  // However short the gap: an end written 15 seconds before the engine started was written while nothing
  // watched, and another session may have switched the folder since. So was a start.
  session.run("claude:quick", "quick", ws);
  session.run("claude:began", "began", ws);
  records.onTurn(mark("quick", "start", T + 3000));
  assert.deepEqual(where("quick"), ["team/work", SHA2]);
  writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/elsewhere\n");
  const restarted = new TurnRecords(db, { since: T + 5 * MIN, now: () => T + 5 * MIN });
  restarted.onTurn(mark("quick", "end", T + 5 * MIN - 15_000, "finished"));
  assert.deepEqual([lastTurn(db, "claude:quick")?.ended, ...where("quick")], ["finished", null, null]);
  restarted.onTurn(mark("began", "start", T + 5 * MIN - 15_000));
  assert.deepEqual(where("began"), [null, null]);
  // From the moment it started, the engine sees what happens as it happens.
  restarted.onTurn(mark("began", "end", T + 5 * MIN, "finished"));
  assert.deepEqual(where("began"), ["elsewhere", null]);
});

test("a turn found interrupted gets the checkout only from an engine that saw its session alive: never one another session may have switched since", async () => {
  const db = openDb(":memory:");
  const ws = checkout("co-died", "ref: refs/heads/team/work", { "refs/heads/team/work": SHA1, "refs/heads/other": SHA2 });
  const session = db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES (?, 'claude', ?, ?)");
  for (const id of ["down", "up", "next"]) session.run(`claude:${id}`, id, ws);
  logged(db, "down", "up", "next");
  const where = (id: string) => [lastTurn(db, `claude:${id}`)?.ended, lastTurn(db, `claude:${id}`)?.branch, lastTurn(db, `claude:${id}`)?.commit];

  // The engine stops with a turn open. The agent dies, and another session switches the folder's branch.
  const first = recorder(db, T);
  first.records.onTurn(mark("down", "start", T + 1000));
  assert.deepEqual(where("down"), [null, "team/work", SHA1]);
  writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/other\n");
  const again = recorder(db, T + 60 * MIN);
  again.says.set("claude:down", "gone");
  again.clock.t += MIN;
  await again.records.reconcile();
  await again.records.reconcile();
  assert.deepEqual(where("down"), ["interrupted", null, null], "the other session's branch is not written on it");

  // An engine that was running throughout saw the session alive, then gone: what the turn left is read.
  again.records.onTurn(mark("up", "start", again.clock.t));
  again.says.set("claude:up", "gone");
  again.clock.t += MIN;
  await again.records.reconcile();
  await again.records.reconcile();
  assert.deepEqual(where("up"), ["interrupted", "other", SHA2]);

  // A turn closed by the next turn's start ended at some time nobody saw: no checkout is claimed for it.
  again.records.onTurn(mark("next", "start", again.clock.t));
  again.records.onTurn(mark("next", "start", again.clock.t + 5 * MIN));
  const before = db.prepare("SELECT ended, branch, commit_sha FROM turn_records WHERE session = 'claude:next' ORDER BY id LIMIT 1").get() as any;
  assert.deepEqual([before.ended, before.branch, before.commit_sha], ["unknown", null, null]);
});

// --- File changes --------------------------------------------------------------------------------------------------

/** Both trackers on one ledger, given each mark as main.ts gives it: the record first, the same time to both. */
function measured(name: string, cwd: string | null = join(root, name)) {
  if (cwd) {
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "a.ts"), "one\n");
  }
  const db = openDb(":memory:");
  db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES ('claude:s1', 'claude', 's1', ?)").run(cwd);
  logged(db, "s1");
  const says = new Map<string, TurnEvidence>();
  const records = new TurnRecords(db, { evidence: (session: string) => says.get(session) ?? "unknown" });
  const tracker = new TurnChanges(db, new Engine(db, []), join(root, "data"));
  trackers.push(tracker);
  // As main.ts wires them: the records say which marks begin and end a turn, and the tracker is told of each.
  const moved = (move: TurnMove) => {
    if (move.endedAt === null) tracker.begin(move.session, move.startedAt);
    else if (move.endedAt === move.startedAt) tracker.drop(move.session, move.startedAt);
    else tracker.end(move.session, move.startedAt, move.endedAt);
  };
  const both = (phase: "start" | "end", at: number, ended?: TurnMark["ended"], turn?: string) => {
    for (const move of records.onTurn(mark("s1", phase, at, ended, turn))) moved(move);
  };
  return { db, records, tracker, both, moved, says, file: cwd && join(cwd, "src", "a.ts") };
}

test("a measured turn: pending while it runs, then recorded with its file-change row, which has the record's own start time", async () => {
  const m = measured("ws-measured");
  const t = Date.now();
  m.both("start", t);
  assert.deepEqual([lastTurn(m.db, "claude:s1")?.changes, lastTurn(m.db, "claude:s1")?.changesId], ["pending", null]);
  await m.tracker.settled(); // the baseline is taken
  writeFileSync(m.file!, "one\ntwo\n");
  m.both("end", t + 400, "finished");
  // Ended, and its changes still being measured: a reader sees exactly that.
  assert.deepEqual(
    turnsBetween(m.db, "claude:s1", t, t + 400).map((r) => [r.ended, r.changes]),
    [["finished", "pending"]],
  );
  await m.tracker.settled();
  const turn = lastTurn(m.db, "claude:s1")!;
  const row = m.db.prepare("SELECT id, turn_at, end_at, files FROM turn_changes WHERE session = 'claude:s1'").get() as any;
  assert.deepEqual([turn.changes, turn.changesId], ["recorded", row.id]);
  assert.deepEqual([row.turn_at, row.end_at], [turn.startedAt, turn.endedAt], "the two records join on session and start");
  assert.deepEqual(
    JSON.parse(row.files).map((f: any) => f.path),
    ["src/a.ts"],
  );
  assert.equal(turnChangesOf(m.db, "claude:s1").length, 1);
});

test("a turn that will never have a file-change row says none: no folder, a turn read as history, a baseline that failed", async (context) => {
  const nowhere = measured("ws-nowhere", null);
  const t = Date.now();
  nowhere.both("start", t);
  nowhere.both("end", t + 100, "finished");
  await nowhere.tracker.settled();
  assert.deepEqual([lastTurn(nowhere.db, "claude:s1")?.ended, lastTurn(nowhere.db, "claude:s1")?.changes], ["finished", "none"]);

  const history = measured("ws-history");
  history.both("start", t - 60 * MIN);
  history.both("end", t - 59 * MIN, "finished");
  await history.tracker.settled();
  assert.deepEqual([lastTurn(history.db, "claude:s1")?.ended, lastTurn(history.db, "claude:s1")?.changes], ["finished", "none"]);
  assert.equal(turnChangesOf(history.db, "claude:s1").length, 0);

  const failing = measured("ws-failing");
  context.mock.method(WorkspaceSnapshots.prototype, "snapshot", async () => Promise.reject(new Error("no snapshot")), { times: 1 });
  failing.both("start", t);
  assert.equal(lastTurn(failing.db, "claude:s1")?.changes, "pending");
  failing.both("end", t + 100, "finished");
  await failing.tracker.settled();
  assert.equal(lastTurn(failing.db, "claude:s1")?.changes, "none");
  assert.equal(turnChangesOf(failing.db, "claude:s1").length, 0);
});

test("a measurement a stopped engine left pending becomes none, and can never become recorded", async () => {
  const ledger = join(root, "pending.db");
  const first = openDb(ledger);
  first.prepare("INSERT INTO turn_records (session, started_at, changes) VALUES ('claude:open', ?, 'pending')").run(T);
  first
    .prepare("INSERT INTO turn_records (session, started_at, ended_at, ended, closed_by, changes) VALUES ('claude:ended', ?, ?, 'finished', 'log', 'pending')")
    .run(T, T + 1);
  first
    .prepare(
      "INSERT INTO turn_records (session, started_at, ended_at, ended, closed_by, changes, changes_id) VALUES ('claude:kept', ?, ?, 'finished', 'log', 'recorded', 7)",
    )
    .run(T, T + 1);
  // An engine that stopped between writing a turn's file-change row and linking it: the row exists.
  first
    .prepare(
      "INSERT INTO turn_records (session, started_at, ended_at, ended, closed_by, changes) VALUES ('claude:written', ?, ?, 'finished', 'log', 'pending')",
    )
    .run(T, T + 1);
  first.prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, files) VALUES ('claude:written', ?, ?, 'complete', '[]')").run(T - 5000, T - 4000); // an earlier turn's
  const written = first
    .prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, files) VALUES ('claude:written', ?, ?, 'complete', '[]')")
    .run(T, T + 1);
  first.close();

  const db = openDb(ledger);
  new TurnRecords(db, { since: T + 60 * MIN });
  assert.deepEqual(
    rows(db).map((r) => [r.session, r.changes, r.changes_id]),
    [
      ["claude:open", "none", null],
      ["claude:ended", "none", null],
      ["claude:kept", "recorded", 7],
      ["claude:written", "recorded", Number(written.lastInsertRowid)],
    ],
  );
  // Nothing can write a row for them now: `recorded` is only ever given to a measurement under way.
  markTurnChanges(db, "claude:open", T, "recorded", 99);
  markTurnChanges(db, "claude:ended", T, "recorded", 99);
  markTurnChanges(db, "claude:ended", T, "pending");
  assert.deepEqual(
    rows(db).map((r) => r.changes),
    ["none", "none", "recorded", "recorded"],
  );
  db.close();
});

test("a turn's file-change row and its record's link to it are one write: if the link fails, there is no row", async () => {
  const m = measured("ws-atomic");
  // Stands in for the engine stopping between the two: the second write can't be made.
  m.db.exec(
    "CREATE TRIGGER stop_between BEFORE UPDATE OF changes ON turn_records WHEN NEW.changes = 'recorded' BEGIN SELECT RAISE(ABORT, 'stopped here'); END",
  );
  const t = Date.now();
  m.both("start", t);
  await m.tracker.settled();
  writeFileSync(m.file!, "one\ntwo\n");
  m.both("end", t + 300, "finished");
  await m.tracker.settled();
  assert.equal((m.db.prepare("SELECT COUNT(*) AS n FROM turn_changes").get() as any).n, 0, "no row is left that no record names");
  assert.deepEqual([lastTurn(m.db, "claude:s1")?.ended, lastTurn(m.db, "claude:s1")?.changes], ["finished", "none"]);
});

test("a measurement is its session's and its start's: an end that arrives late leaves the next turn's measurement alone", async () => {
  // Reconciliation closes one session's turn, then waits on another session's evidence. Meanwhile the first
  // session begins a new turn. Each closure is told at once, and by the start of the turn it ended.
  const db = openDb(":memory:");
  let other: TurnEvidence | Promise<TurnEvidence> = "busy";
  const clock = { t: T };
  const records = new TurnRecords(db, { since: T, now: () => clock.t, evidence: (session: string) => (session === "claude:a" ? "gone" : other) });
  const told: string[] = [];
  const tell = (move: TurnMove) => told.push(`${move.session} ${move.startedAt - T} ${move.endedAt === null ? "began" : `ended ${move.endedAt - T}`}`);
  logged(db, "a", "b");
  for (const id of ["a", "b"]) for (const move of records.onTurn(mark(id, "start", T))) tell(move);
  clock.t = T + MIN;
  await records.reconcile(tell); // first sight of a's process gone
  let answer!: (found: TurnEvidence) => void;
  other = new Promise<TurnEvidence>((ok) => {
    answer = ok;
  });
  clock.t = T + 2 * MIN;
  const pass = records.reconcile(tell); // closes a's turn, then waits on b's evidence
  await new Promise((ok) => setImmediate(ok));
  assert.deepEqual(told.slice(2), ["claude:a 0 ended 120000"], "told before the wait on b is over");
  for (const move of records.onTurn(mark("a", "start", T + 2 * MIN + 500))) tell(move); // a's next turn begins meanwhile
  answer("busy");
  await pass;
  assert.deepEqual(told.slice(2), ["claude:a 0 ended 120000", "claude:a 120500 began"]);

  // And the tracker itself: told that an earlier turn ended, it doesn't end the one it is measuring.
  const m = measured("ws-late-end");
  const t = Date.now();
  m.tracker.begin("claude:s1", t - 5000);
  m.records.onTurn(mark("s1", "start", t - 5000));
  await m.tracker.settled();
  m.tracker.end("claude:s1", t - 60_000, t - 9000); // a turn that isn't the one open
  await m.tracker.settled();
  assert.equal(turnChangesOf(m.db, "claude:s1").length, 0, "the open measurement wasn't closed by another turn's end");
  writeFileSync(m.file!, "one\nlater\n");
  m.tracker.end("claude:s1", t - 5000, t);
  await m.tracker.settled();
  assert.deepEqual(
    turnChangesOf(m.db, "claude:s1").map((c) => [c.turnAt, c.endAt, c.files.length]),
    [[t - 5000, t, 1]],
  );
});

test("a turn closed because its process is gone has its file changes measured then", async () => {
  const m = measured("ws-gone");
  const t = Date.now() - 20_000; // live, and old enough for the runtime's evidence to count
  m.both("start", t);
  await m.tracker.settled(); // the baseline is taken
  writeFileSync(m.file!, "one\nchanged before it died\n");
  m.says.set("claude:s1", "gone");
  assert.deepEqual(await m.records.reconcile(m.moved), []);
  // main.ts has each closed turn told to the file-change tracker as that turn's end.
  const closed = await m.records.reconcile(m.moved);
  assert.equal(closed.length, 1);
  await m.tracker.settled();
  const turn = lastTurn(m.db, "claude:s1")!;
  assert.deepEqual([turn.ended, turn.changes], ["interrupted", "recorded"]);
  assert.equal((m.db.prepare("SELECT turn_at FROM turn_changes WHERE id = ?").get(turn.changesId) as any).turn_at, turn.startedAt);
});

// --- Reading and expiry --------------------------------------------------------------------------------------------

test("startup upkeep doesn't erase an open turn whose end, inside the 30 days, is still unread in its log", () => {
  const ledger = join(root, "upkeep.db");
  const day = 24 * 60 * MIN;
  const now = T + 90 * day;
  const first = openDb(ledger);
  recorder(first, now - 31 * day).records.onTurn(mark("s1", "start", now - 31 * day));
  first.close(); // the engine stops. The turn ends two days later, and the engine starts a month after it began.

  const db = openDb(ledger);
  // main.ts's order at startup: the upkeep first, then the logs are read.
  assert.equal(tidyLedger(db, now).turns, 0);
  assert.equal(lastTurn(db, "claude:s1")?.ended, null, "still there for its end to find");
  recorder(db, now).records.onTurn(mark("s1", "end", now - 29 * day, "finished"));
  const turn = lastTurn(db, "claude:s1");
  assert.deepEqual([turn?.startedAt, turn?.endedAt, turn?.ended], [now - 31 * day, now - 29 * day, "finished"]);
  assert.equal(tidyLedger(db, now).turns, 0, "ended inside the 30 days: kept");
  assert.equal(tidyLedger(db, now + 2 * day).turns, 1, "and gone 30 days after its end");
  db.close();
});

test("turnsBetween gives every turn that overlaps a time range, the open one included, from the ledger alone", () => {
  const db = openDb(":memory:");
  const { records } = recorder(db);
  records.onTurn(mark("s1", "start", T));
  records.onTurn(mark("s1", "end", T + 1 * MIN, "finished"));
  records.onTurn(mark("s1", "start", T + 10 * MIN));
  records.onTurn(mark("s1", "end", T + 12 * MIN, "stopped"));
  records.onTurn(mark("s1", "start", T + 20 * MIN));
  records.onTurn(mark("other", "start", T + 11 * MIN));
  const starts = (from: number, to: number) => turnsBetween(db, "claude:s1", from, to).map((t) => (t.startedAt - T) / MIN);

  assert.deepEqual(starts(T, T + 30 * MIN), [0, 10, 20]);
  assert.deepEqual(starts(T + 2 * MIN, T + 9 * MIN), [], "between turns");
  assert.deepEqual(starts(T + 11 * MIN, T + 11 * MIN), [10], "a turn under way at that moment");
  assert.deepEqual(starts(T + 1 * MIN, T + 10 * MIN), [0, 10], "the range's edges count");
  assert.deepEqual(starts(T + 25 * MIN, T + 99 * MIN), [20], "an open turn runs on");
  assert.deepEqual(starts(T - 9 * MIN, T - 1), []);
  // Overlap, edge by edge. The turn of minutes 10 to 12:
  assert.deepEqual(starts(T + 11 * MIN, T + 15 * MIN), [10], "began before the range and ended inside it");
  assert.deepEqual(starts(T + 5 * MIN, T + 11 * MIN), [10], "began inside the range and ended after it");
  assert.deepEqual(starts(T + 10 * MIN + 1, T + 12 * MIN - 1), [10], "covers the whole range");
  assert.deepEqual(starts(T + 9 * MIN, T + 13 * MIN), [10], "lies inside the range");
  assert.deepEqual(starts(T + 12 * MIN, T + 19 * MIN), [10], "ended at the range's first instant");
  assert.deepEqual(starts(T + 12 * MIN + 1, T + 20 * MIN - 1), [], "ended just before, and the next began just after");
  assert.deepEqual(starts(T + 5 * MIN, T + 10 * MIN), [10], "began at the range's last instant");
  assert.deepEqual(starts(T + 5 * MIN, T + 10 * MIN - 1), [], "began just after the range");
  // The open turn of minute 20: any range reaching its start overlaps it, and none before it does.
  assert.deepEqual(starts(T + 19 * MIN, T + 20 * MIN), [20]);
  assert.deepEqual(starts(T + 13 * MIN, T + 20 * MIN - 1), []);
  assert.deepEqual(starts(T + 11 * MIN, T + 500 * MIN), [10, 20], "an ended turn and the open one together");
  const open = turnsBetween(db, "claude:s1", T + 25 * MIN, T + 99 * MIN)[0];
  assert.deepEqual([open.ended, open.endedAt, open.changes, open.changesId], [null, null, "none", null]);
  assert.equal(lastTurn(db, "claude:s1")?.startedAt, T + 20 * MIN);
});

test("turn records expire with file-change records, 30 days after they end, and a first read of old logs keeps exactly those", async () => {
  const db = openDb(":memory:");
  const now = T + 90 * 24 * 60 * MIN;
  const day = 24 * 60 * MIN;
  const add = db.prepare("INSERT INTO turn_records (session, started_at, ended_at, ended, closed_by) VALUES (?, ?, ?, ?, ?)");
  add.run("claude:old", now - 40 * day, now - 40 * day + 1000, "finished", "log");
  add.run("claude:old-open", now - 40 * day, null, null, null); // never ended: not the upkeep's to drop
  add.run("claude:edge", now - TURN_CHANGES_KEEP_MS - 1, now - TURN_CHANGES_KEEP_MS + 1, "finished", "log"); // ended inside the window
  add.run("claude:new", now - 2 * day, now - 2 * day + 1000, "interrupted", "evidence");
  add.run("claude:new-open", now - 2 * day, null, null, null);
  db.prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, files) VALUES ('claude:old', ?, ?, 'complete', '[]')").run(
    now - 40 * day,
    now - 40 * day + 1000,
  );

  const tidied = tidyLedger(db, now);
  assert.deepEqual([tidied.removed, tidied.turns], [1, 1]);
  assert.deepEqual(
    rows(db).map((r) => r.session),
    ["claude:old-open", "claude:edge", "claude:new", "claude:new-open"],
  );
  assert.equal(tidyLedger(db, now).turns, 0);

  // Reading months of old logs for the first time: a turn counts by its end, as the upkeep above counts it.
  const { records, clock, says } = recorder(db, now);
  records.onTurn(mark("ancient", "start", now - 31 * day));
  records.onTurn(mark("ancient", "end", now - 31 * day + 1000, "finished"));
  assert.equal(lastTurn(db, "claude:ancient"), null, "ended outside the 30 days: no record");
  records.onTurn(mark("long", "start", now - 31 * day));
  records.onTurn(mark("long", "end", now - 29 * day, "finished"));
  const long = lastTurn(db, "claude:long");
  assert.deepEqual([long?.startedAt, long?.endedAt, long?.ended], [now - 31 * day, now - 29 * day, "finished"], "began outside, ended inside: kept");
  assert.equal(tidyLedger(db, now).turns, 0, "and the upkeep agrees");
  records.onTurn(mark("recent", "start", now - 29 * day));
  assert.equal(lastTurn(db, "claude:recent")?.startedAt, now - 29 * day);
  // Two old turns in a row: the first ended, by the second's start, outside the 30 days.
  records.onTurn(mark("pair", "start", now - 40 * day));
  records.onTurn(mark("pair", "start", now - 35 * day));
  records.onTurn(mark("pair", "end", now - 20 * day, "finished"));
  assert.deepEqual(
    rows(db)
      .filter((r) => r.session === "claude:pair")
      .map((r) => r.started_at),
    [now - 35 * day],
  );
  // A turn from long ago that its log never ended is dropped, not concluded about: by the recorder, once the
  // log is read to its end and holds no end for it. The upkeep leaves open turns alone.
  records.onTurn(mark("dangling", "start", now - 45 * day));
  records.onTurn(mark("alive", "start", now - 45 * day));
  logged(db, "dangling", "alive");
  says.set("claude:dangling", "gone");
  says.set("claude:alive", "busy");
  clock.t = now + MIN;
  assert.equal(tidyLedger(db, now).turns, 0);
  assert.deepEqual(await records.reconcile(), []);
  assert.equal(lastTurn(db, "claude:dangling")?.ended, null, "one look is not enough");
  assert.deepEqual(await records.reconcile(), [], "dropped, not closed: no ending is claimed for it");
  assert.equal(lastTurn(db, "claude:dangling"), null);
  assert.equal(lastTurn(db, "claude:alive")?.ended, null, "a session still working keeps its turn, however old");
  assert.equal(lastTurn(db, "claude:old-open")?.ended, null, "and one whose log isn't known to be read stays");
  // A turn past its keeping whose log is gone altogether has nothing left to wait for.
  db.prepare("INSERT INTO files (path, agent, offset, size, mtime) VALUES (?, 'claude', 9, 9, 1)").run(join(root, "deleted.jsonl"));
  db.prepare("UPDATE sessions SET file = ? WHERE key = 'claude:alive'").run(join(root, "deleted.jsonl"));
  says.set("claude:alive", "gone");
  await records.reconcile();
  await records.reconcile();
  assert.equal(lastTurn(db, "claude:alive"), null);
});
