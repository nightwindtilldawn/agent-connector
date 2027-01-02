// Turn records (src/turn-records.ts): a turn is saved when it starts, so a stopped engine doesn't lose it, and is
// closed with how it ended: by the agent's own log first, and as interrupted only when the session's process or
// thread is known to be gone. Temporary ledgers, logs and folders only. No agent is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";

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
process.env.GROK_HOME = join(root, "grok");
process.env.DSH_HOME = join(root, "dsh");

const { TURN_ENDINGS } = await import("../src/api-types.ts");
const { openDb, tidyLedger, TURN_CHANGES_KEEP_MS } = await import("../src/db.ts");
const { MIGRATIONS, noteFilesRead, SCHEMA_VERSION } = await import("../src/migrations.ts");
const { Engine } = await import("../src/engine.ts");
const { CHUNK, heardTo } = await import("../src/turn-marks.ts");
const { LongLine } = await import("../src/long-line.ts");
const { claude } = await import("../src/agents/claude.ts");
const { codex, codexTurnOpen } = await import("../src/agents/codex.ts");
const { grok, grokTurnOpen } = await import("../src/agents/grok.ts");
const { deepseek, deepseekTurnOpen } = await import("../src/agents/deepseek.ts");
const { TurnChanges, turnChangesOf } = await import("../src/turn-changes.ts");
const { WorkspaceSnapshots } = await import("../src/workspace-snapshots.ts");
const { TurnRecords, checkoutHead, followTurns, lastTurn, linkTurnChanges, markTurnChanges, readThrough, tidyTurns, turnsBetween } = await import(
  "../src/turn-records.ts"
);
const { claudeTurnEvidence } = await import("../src/messaging/integrations/claude.ts");
const { codexIntegration } = await import("../src/messaging/integrations/codex.ts");
const { grokTurnEvidence } = await import("../src/messaging/integrations/grok.ts");
const { deepseekTurnEvidence } = await import("../src/messaging/integrations/deepseek.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { TRANSCRIPT_AGENTS } = await import("../src/agents/index.ts");
const { ClaudeChannel } = await import("../src/claude-channel.ts");
const { ProcessEvidence, SessionProcesses } = await import("../src/live.ts");
type TurnEvidence = import("../src/turn-records.ts").TurnEvidence;
type TurnMark = import("../src/agents/types.ts").TurnMark;
type SessionUpdate = import("../src/agents/types.ts").SessionUpdate;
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
    ticks: () => clock.t,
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
    itsLog(db, `claude:${id}`, quietLog);
  }
}
/** The ledger as it is once the engine has read `path` as the session's own log. */
function itsLog(db: any, session: string, path: string) {
  db.prepare("UPDATE sessions SET file = ? WHERE key = ?").run(path, session);
  db.prepare("DELETE FROM session_files WHERE session = ?").run(session);
  db.prepare("INSERT INTO session_files (session, path, own) VALUES (?, ?, 1)").run(session, path);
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
  // The end of one that only a late copy told of can be put right, and nothing else of it. It never opens again.
  db.exec("INSERT INTO turn_records (session, started_at, ended, ended_at, closed_by, late) VALUES ('claude:late', 5, 'unknown', 9, 'next-start', 1)");
  const late = (change: string) => () => db.prepare(`UPDATE turn_records SET ${change} WHERE session = 'claude:late'`).run();
  for (const change of ["ended = NULL, ended_at = NULL, closed_by = NULL", "ended = 'interrupted'", "closed_by = 'evidence'", "started_at = 1", "late = 0"])
    assert.throws(late(change), /An ended turn never changes/, change);
  late("ended_at = 8")();
  late("ended = 'finished', ended_at = 7, closed_by = 'log'")();
  assert.throws(late("ended_at = 6"), /An ended turn never changes/, "its log gave its end");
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
    // `folder` is where the session worked, by its log: the sessions table has the same path.
    [
      "id",
      "session",
      "started_at",
      "ended_at",
      "ended",
      "branch",
      "commit_sha",
      "changes",
      "changes_id",
      "closed_by",
      "end_timed",
      "end_unsure",
      "idle_at",
      "turn_id",
      "late",
      "folder",
    ],
  );
  assert.deepEqual(
    (db.prepare("PRAGMA table_info(turn_record_claims)").all() as any[]).map((c) => c.name),
    ["turn", "claim", "acquired_at"],
  );
  // A mark is stored as the log's mark and no more: its phase, its time, the client's name for the turn and the manner
  // of an end. Beside them stands how it was read.
  assert.deepEqual(
    (db.prepare("PRAGMA table_info(turn_marks)").all() as any[]).map((c) => c.name),
    ["id", "session", "phase", "at", "turn_id", "ended", "read_at", "missed", "waiting", "apart"],
  );
  assert.deepEqual(
    (db.prepare("PRAGMA table_info(session_files)").all() as any[]).map((c) => c.name),
    ["session", "path", "own", "before_at", "read_at", "behind", "through_at", "last_start", "start_read"],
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

test("Grok's and the DeepSeek Harness's logs: the reason an end mark gives is passed on, and an end without one says only that", () => {
  const grokPath = join(root, "grok", "sessions", "ws", "g1", "updates.jsonl");
  const update = (sessionUpdate: string, extra: object = {}) => ({
    method: "_x.ai/session/update",
    params: { sessionId: "g1", update: { sessionUpdate, ...extra }, _meta: { agentTimestampMs: T } },
  });
  const grokEnd = (extra: object) => marks(grok, [update("turn_completed", { prompt_id: "p1", ...extra })], grokPath).map((m) => [m.phase, m.ended]);
  assert.deepEqual(
    marks(grok, [update("user_message_chunk", { content: { type: "text", text: "x" } })], grokPath).map((m) => [m.phase, m.ended]),
    [["start", undefined]],
  );
  assert.deepEqual(grokEnd({ stop_reason: "end_turn", usage: {} }), [["end", "finished"]]);
  assert.deepEqual(grokEnd({ stop_reason: "cancelled" }), [["end", "stopped"]]);
  // Reasons this reader has no plain meaning for, and none at all: the turn ended, and that is all the log says.
  assert.deepEqual(grokEnd({ stop_reason: "interrupted" }), [["end", undefined]]);
  assert.deepEqual(grokEnd({ stop_reason: "max_tokens" }), [["end", undefined]]);
  assert.deepEqual(grokEnd({ stop_reason: 7 }), [["end", undefined]]);
  assert.deepEqual(grokEnd({}), [["end", undefined]]);

  const dshPath = join(root, "dsh", "sessions", "ws", "d1", "session.v4.jsonl");
  const head = { type: "session", version: 4, id: "d1", cwd: "C:\\work", createdAt: T };
  const dshEnd = (data: object) => marks(deepseek, [head, { type: "turn/end", seq: 2, time: T + 5, data }], dshPath).map((m) => [m.phase, m.ended]);
  assert.deepEqual(
    marks(deepseek, [head, { type: "turn/start", seq: 1, time: T + 1, data: { turn: 1 } }], dshPath).map((m) => [m.phase, m.ended]),
    [["start", undefined]],
  );
  assert.deepEqual(dshEnd({ turn: 1, reason: { kind: "completed" } }), [["end", "finished"]]);
  assert.deepEqual(dshEnd({ turn: 1, reason: { kind: "something-else" } }), [["end", undefined]]);
  assert.deepEqual(dshEnd({ turn: 1, reason: "completed" }), [["end", undefined]]);
  assert.deepEqual(dshEnd({ turn: 1 }), [["end", undefined]]);

  // And so into the records: such a turn finished, where before it could only be unknown.
  const db = openDb(":memory:");
  const { records } = recorder(db);
  for (const m of marks(grok, [update("user_message_chunk"), { ...update("turn_completed", { stop_reason: "end_turn" }) }], grokPath))
    records.onTurn({ agent: "grok", ...m, at: m.phase === "start" ? T : T + 900 });
  for (const m of marks(
    deepseek,
    [head, { type: "turn/start", seq: 1, time: T + 1 }, { type: "turn/end", seq: 2, time: T + 5, data: { reason: { kind: "completed" } } }],
    dshPath,
  ))
    records.onTurn({ agent: "deepseek", ...m });
  assert.deepEqual(
    rows(db).map((r) => [r.session, r.ended]),
    [
      ["grok:g1", "finished"],
      ["deepseek:d1", "finished"],
    ],
  );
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
    endTimed: true,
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
  // An end with nothing open is no turn's.
  records.onTurn(mark("s2", "end", T, "finished"));
  assert.equal(lastTurn(db, "claude:s2"), null);
});

test("a log read again from its top makes no second turn, with nothing after it to hide behind, and its record keeps naming its own row", async () => {
  const m = measured("ws-replay");
  const t = Date.now() + MIN; // (after the snapshots, however long they take)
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
    first.map((r) => [r.started_at, r.ended_at, r.ended, r.changes]),
    [[t, t + 5000, "finished", "recorded"]],
  );
  const [row] = m.db.prepare("SELECT id, turn_at, end_at FROM turn_changes").all() as any[];
  assert.deepEqual([row.id, row.turn_at, row.end_at], [first[0].changes_id, t, t + 5000]);
  for (let again = 0; again < 2; again++) {
    for (const [phase, at, ended] of log) {
      m.both(phase, at, ended);
      await m.tracker.settled();
    }
  }
  // The record is as it was, and the turn isn't measured again: its files changed once.
  assert.deepEqual(rows(m.db), first);
  assert.equal(turnChangesOf(m.db, "claude:s1").length, 1);
});

test("the client's own turn id tells turns apart: two Codex tasks a second apart are two turns, and each end is its own turn's", async () => {
  const m = measured("ws-ids");
  const t = Date.now() + MIN; // (after the snapshots, however long they take)
  m.both("start", t, undefined, "turn-1");
  await m.tracker.settled();
  m.says.set("claude:s1", "busy");
  await m.reconcile();
  m.both("start", t + 1000, undefined, "turn-2"); // no end for the first: it ended by here
  await m.tracker.settled();
  m.both("end", t + 1500, "stopped", "turn-1"); // the first one's end, written late: not the open turn's
  m.both("end", t + 4000, "finished", "turn-2");
  await m.tracker.settled();
  const two = rows(m.db).map((r) => [r.turn_id, r.started_at, r.ended_at, r.ended]);
  assert.deepEqual(two, [
    ["turn-1", t, t + 1000, "stopped"], // its end says how it ended, and no longer when: the next one had begun
    ["turn-2", t + 1000, t + 4000, "finished"],
  ]);
  // Each is measured as the turn it is, from its own start to its own end, and its record names its row.
  const spans = m.db.prepare("SELECT id, turn_at, end_at FROM turn_changes ORDER BY id").all() as any[];
  assert.deepEqual(
    spans.map((c) => [c.turn_at, c.end_at]),
    [
      [t, t + 1000],
      [t + 1000, t + 4000],
    ],
  );
  // (When the first was over, nothing says: it may have been before its folder was first looked at.)
  assert.deepEqual(
    rows(m.db).map((r) => [r.changes, r.changes_id]),
    [
      ["none", null],
      ["recorded", spans[1].id],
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

test("the DeepSeek Harness numbers its turns: two that start 750 ms apart are two turns, and each end is its own turn's", () => {
  const dir = join(root, "dsh", "sessions", "ws", "numbered");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "session.v4.jsonl");
  const head = { type: "session", version: 4, id: "numbered", cwd: "C:\\work", createdAt: T };
  const start = (at: number, turn: unknown) => ({ type: "turn/start", seq: 1, time: T + at, data: { turn } });
  const end = (at: number, turn: unknown) => ({ type: "turn/end", seq: 2, time: T + at, data: { turn, reason: { kind: "completed" } } });
  const write = (...lines: object[]) => appendFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  const live = wiredFor([deepseek], join(root, "numbered.db"), T);
  const turns = () => rows(live.db).map((r) => [String(r.turn_id), r.started_at - T, r.ended_at && r.ended_at - T, r.ended]);
  write(head, start(1000, 1), start(1750, 2), end(9000, 2));
  live.read();
  const two = [
    ["1", 1000, 1750, "unknown"],
    ["2", 1750, 9000, "finished"],
  ];
  assert.deepEqual(turns(), two);
  // An end written late is its own turn's, not the open one's.
  write(start(20_000, 3), start(20_500, 4), end(21_000, 3));
  live.read();
  assert.deepEqual(turns(), [...two, ["3", 20_000, 20_500, "finished"], ["4", 20_500, null, null]]);
  write(end(30_000, 4));
  live.read();
  assert.deepEqual(turns().at(-1), ["4", 20_500, 30_000, "finished"]);
  // A number used again is a turn of its own: after its turn ended, after later turns, and where it never ended.
  write(start(40_000, 4), end(45_000, 4), start(50_000, 2), end(55_000, 2), start(60_000, 3));
  live.read();
  write(start(70_000, 3), end(75_000, 3), start(80_000, 5));
  live.read();
  assert.deepEqual(turns().slice(3), [
    ["4", 20_500, 30_000, "finished"],
    ["4", 40_000, 45_000, "finished"],
    ["2", 50_000, 55_000, "finished"],
    ["3", 60_000, 70_000, "unknown"],
    ["3", 70_000, 75_000, "finished"],
    ["5", 80_000, null, null],
  ]);
  // The same start twice in half a second is one turn's.
  write(end(85_000, 5), start(90_000, 6), start(90_500, 6), end(95_000, 6));
  live.read();
  assert.deepEqual(turns().slice(-2), [
    ["5", 80_000, 85_000, "finished"],
    ["6", 90_000, 95_000, "finished"],
  ]);
  // The whole log read again, from a copy: every turn in it is recorded already.
  const all = turns();
  writeFileSync(`${file}.zstd`, zstdCompressSync(readFileSync(file)));
  rmSync(file);
  live.read();
  assert.deepEqual(turns(), all);
  // A start with no number is told apart by its time alone, as before.
  assert.deepEqual(
    marks(deepseek, [head, start(1000, undefined), start(2000, null), start(3000, 7), end(4000, 7)], file).map((m) => m.turn),
    [undefined, undefined, 7, 7],
  );
  live.db.close();
});

test("a numbered turn's start and end written twice are one turn, right after it ended and later; its number with another start is another", async (context) => {
  stubSnapshots(context);
  const dir = join(root, "dsh", "sessions", "ws", "twice");
  mkdirSync(dir, { recursive: true });
  const live = wiredFor([deepseek], join(root, "numbered-twice.db"), T);
  const cwd = join(root, "ws-twice");
  mkdirSync(cwd, { recursive: true });
  const start = (at: number, turn: number) => ({ type: "turn/start", seq: 1, time: T + at, data: { turn } });
  const end = (at: number, turn: number) => ({ type: "turn/end", seq: 2, time: T + at, data: { turn, reason: { kind: "completed" } } });
  const write = (...lines: object[]) => {
    appendFileSync(join(dir, "session.v4.jsonl"), lines.map((l) => JSON.stringify(l) + "\n").join(""));
    live.read();
    return live.tracker.settled();
  };
  const spans = () => rows(live.db).filter((r) => r.session === "deepseek:twice");
  const turns = () => spans().map((r) => [r.started_at - T, r.ended_at - T, r.ended, r.changes]);
  const first = [start(1000, 1), end(5000, 1)];
  await write({ type: "session", version: 4, id: "twice", cwd, createdAt: T }, first[0]);
  await write(first[1], ...first); // in one read
  const one = [1000, 5000, "finished", "recorded"];
  assert.deepEqual(turns(), [one]);
  await write(...first); // and in the next
  assert.deepEqual(turns(), [one]);
  await write(start(9000, 1), ...first); // the number again, for a turn of its own
  await write(end(12_000, 1));
  assert.deepEqual(turns(), [one, [9000, 12_000, "finished", "recorded"]]);
  assert.deepEqual(
    turnChangesOf(live.db, "deepseek:twice").map((c) => [c.turnAt - T, c.endAt - T]),
    [
      [1000, 5000],
      [9000, 12_000],
    ],
  );
  live.db.close();
  rmSync(dir, { recursive: true }); // the tests after this one read every log there is
});

test("a mark with no time that names its turn is that turn's: a usage limit is never taken for an interruption", async (context) => {
  stubSnapshots(context);
  const id = "0190cccc-0000-7ccc-8ddd-000000000005";
  const key = `codex:${id}`;
  const cwd = join(root, "ws-untimed");
  mkdirSync(cwd, { recursive: true });
  const file = join(root, "codex", "sessions", "2026", "12", "20", `rollout-2026-12-20T12-00-00-${id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const live = wiredFor([codex], join(root, "untimed.db"), T, key);
  const write = (...lines: object[]) => appendFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  const read = async (at: number) => {
    live.clock.t = T + at;
    live.read();
    await live.tracker.settled();
  };
  const event = (at: number | undefined, type: string, turn: string, extra: object = {}) => ({
    ...(at !== undefined && { timestamp: iso(T + at) }),
    type: "event_msg",
    payload: { type, turn_id: turn, ...extra },
  });
  const turns = () =>
    turnsBetween(live.db, key, T, T + 60 * MIN).map((t) => [t.startedAt - T, t.endedAt && t.endedAt - T, t.ended, t.endTimed, t.changes, t.branch]);
  write({ timestamp: iso(T), type: "session_meta", payload: { id, timestamp: iso(T), cwd } }, event(1000, "task_started", "a"));
  await read(2000);
  // (Its thread is seen in the turn after the first snapshot. The end's time doesn't tell which came first.)
  live.says.evidence = () => "busy";
  await live.reconcile();
  live.says.evidence = () => "gone";
  write(event(undefined, "task_complete", "a", { error: { codex_error_info: "usage_limit_exceeded" } }));
  await read(9000);
  const a = [1000, 9000, "usage-limit", false, "recorded", null];
  assert.deepEqual(turns(), [a], "it had ended by the time it was read, and the record says no more than that");
  await live.reconcile();
  await live.reconcile();
  assert.deepEqual(turns(), [a], "that Codex is gone changes nothing");
  // Read with what follows it, the same. One read again, or of a turn that is over, does nothing.
  write(event(10_000, "task_started", "b"), event(undefined, "task_complete", "b"), event(20_000, "task_started", "c"));
  write(event(undefined, "turn_aborted", "b", { reason: "interrupted" }), event(undefined, "task_complete", "a"));
  await read(21_000);
  // (Over before its folder was read, and measured together with the one right before it.)
  const b = [10_000, 21_000, "finished", false, "recorded", null];
  assert.deepEqual(turns(), [a, b, [20_000, null, null, true, "pending", null]]);
  // Another turn's start with no time can't be recorded. It still says that the turn before it is over.
  write(event(undefined, "task_started", "d"));
  await read(30_000);
  const c = [20_000, 30_000, "unknown", false, "none", null]; // whether it still ran at its first snapshot isn't known
  assert.deepEqual(turns(), [a, b, c]);
  write(event(40_000, "task_complete", "d"));
  await read(41_000);
  assert.deepEqual(turns(), [a, b, c]);
  assert.deepEqual(
    turnChangesOf(live.db, key)
      .map((x) => [x.turnAt - T, x.endAt - T])
      .slice(2),
    [
      [20_000, 30_000],
      [30_000, 40_000], // as it always was: a start with no time is measured from when it was read
    ],
  );
  // One whose record can't be written is kept as it is, with no time, and applied later.
  write(event(50_000, "task_started", "e"));
  await read(51_000);
  live.db.exec("CREATE TRIGGER not_now BEFORE UPDATE ON turn_records BEGIN SELECT RAISE(ABORT, 'not now'); END");
  write(event(undefined, "task_complete", "e"));
  await read(55_000);
  assert.equal(turns().at(-1)![2], null);
  live.db.exec("DROP TRIGGER not_now");
  live.clock.t = T + 60_000;
  await live.reconcile();
  assert.deepEqual(turns().at(-1)!.slice(0, 4), [50_000, 55_000, "finished", false]);
  live.db.close();
  rmSync(file);
  // The Harness's numbers do the same. A line with no name and no time ends nothing: whose it is can't be told.
  const lines = (turn: object) => [
    { type: "session", version: 4, id: "untimed", cwd, createdAt: T },
    { type: "turn/start", seq: 1, time: T + 1000, data: { turn: 1 } },
    { type: "turn/end", seq: 2, data: { ...turn, reason: { kind: "completed" } } },
  ];
  const harness = join(root, "dsh", "sessions", "ws", "untimed", "session.v4.jsonl");
  assert.deepEqual(
    marks(deepseek, lines({ turn: 1 }), harness).map((m) => [m.phase, m.at, m.turn, m.ended]),
    [
      ["start", T + 1000, 1, undefined],
      ["end", undefined, 1, "finished"],
    ],
  );
  assert.equal(marks(deepseek, lines({}), harness).length, 1);
});

test("a turn that ran while the engine was down wasn't measured, whatever its file-change row says", async (context) => {
  stubSnapshots(context);
  const log = claudeLog("while-down");
  const cwd = join(root, "ws-while-down");
  mkdirSync(cwd, { recursive: true });
  const line = (at: number, v: object) => appendFileSync(log.file, JSON.stringify({ sessionId: "while-down", timestamp: iso(T + at), cwd, ...v }) + "\n");
  const prompt = (at: number) => line(at, { type: "user", message: { role: "user", content: "go" } });
  const duration = (at: number) => line(at, { type: "system", subtype: "turn_duration", durationMs: 1 });
  prompt(1000);
  duration(9500);
  prompt(9600);
  const live = wired(join(root, "while-down.db"), T + 10_000); // it starts half a second later
  live.clock.t = T + 10_100;
  live.read();
  await live.tracker.settled();
  duration(15_000);
  live.clock.t = T + 16_000;
  live.read();
  await live.tracker.settled();
  assert.deepEqual(
    turnsBetween(live.db, "claude:while-down", T, T + MIN).map((t) => [t.startedAt - T, t.ended, t.changes, t.changesId === null]),
    [
      [1000, "finished", "none", true],
      [9600, "finished", "recorded", false], // it ran on, and was measured from when the engine came
    ],
  );
  assert.deepEqual(
    turnChangesOf(live.db, "claude:while-down").map((c) => [c.turnAt - T, c.endAt - T, c.status]),
    [
      [1000, 9500, "complete"], // as main has it
      [9600, 15_000, "complete"],
    ],
  );
  live.db.close();
  rmSync(log.file);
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
  const t = Date.now() + MIN; // (after the snapshots, however long they take)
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
  const records = new TurnRecords(db, { since, now: () => clock.t, ticks: () => clock.t, evidence });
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
  // The log is right about it, also when it says so later. When the turn was found to be over stays as it was.
  log.duration(T + 5 * MIN);
  again.read();
  assert.deepEqual([open()?.ended, open()?.endedAt, open()?.endTimed], ["finished", turn!.endedAt, false]);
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

/**
 * The engine, the records and the file-change tracker over a ledger file, wired as main.ts wires them. The sessions
 * named are the ones whose process is gone. The engine reads every log the tests before left: the rest say nothing.
 */
const wired = (ledger: string, since: number, ...gone: string[]) => wiredFor([claude], ledger, since, ...gone);
function wiredFor(agents: Array<import("../src/agents/types.ts").Agent>, ledger: string, since: number, ...gone: string[]) {
  const db = openDb(ledger);
  const clock = { t: since };
  const engine = new Engine(db, agents);
  const says = { evidence: (session: string, _turnAt: number): TurnEvidence | Promise<TurnEvidence> => (gone.includes(session) ? "gone" : "unknown") };
  const records = new TurnRecords(db, { since, now: () => clock.t, ticks: () => clock.t, evidence: (session, turnAt) => says.evidence(session, turnAt) });
  const tracker = new TurnChanges(db, engine, join(root, "data"), since, () => clock.t);
  trackers.push(tracker);
  const reconcile = followTurns(engine, records, tracker);
  const read = () => {
    engine.discover();
    return engine.poll();
  };
  // `offset`: where the engine is in the file, which is what sessions and events hold. `heard`: how far its turn marks are known.
  const file = (path: string) => {
    const row = db.prepare("SELECT offset, size, state FROM files WHERE path = ?").get(path) as { offset: number; size: number; state: string };
    return { offset: row.offset, size: row.size, heard: heardTo(row) };
  };
  return { db, clock, says, engine, records, tracker, read, reconcile, file };
}
const claimFor = (db: any, id: string, session: string, at: number) =>
  db
    .prepare(
      `INSERT INTO work_claims (id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
       VALUES (?, ?, 'p', ?, 'claude', '{}', 'corroborated', 'owner-approved', 'active', 'in_progress', ?, ?)`,
    )
    .run(id, `task-${id}`, session, at, at);

test("a mark whose record can't be written is kept, never lost: the log is read on, and the turn ends as its log said", async () => {
  const log = claudeLog("kept-mark");
  const ledger = join(root, "kept-mark.db");
  const first = wired(ledger, T, "claude:kept-mark");
  const turns = (db: any) =>
    turnsBetween(db, "claude:kept-mark", 0, Number.MAX_SAFE_INTEGER).map((t) => [t.startedAt - T, t.endedAt && t.endedAt - T, t.ended]);
  log.prompt(T + 1000);
  first.read();
  assert.equal(readThrough(first.db, "claude:kept-mark"), T, "read to its end, and every mark recorded");
  claimFor(first.db, "c-kept", "claude:kept-mark", T + 2000);
  // The end can't be written whole: the turn's claims can't be stored. The failure outlives the engine.
  first.db.exec("CREATE TRIGGER stop_between BEFORE INSERT ON turn_record_claims BEGIN SELECT RAISE(ABORT, 'stopped here'); END");
  log.duration(T + 5000);
  first.read();
  assert.deepEqual(turns(first.db), [[1000, null, null]], "nothing of the end is written");
  assert.equal((first.db.prepare("SELECT COUNT(*) AS n FROM turn_record_claims").get() as any).n, 0);
  assert.deepEqual(
    (first.db.prepare("SELECT session, phase, at, ended FROM turn_marks WHERE waiting = 1").all() as any[]).map((k) => [k.session, k.phase, k.at - T, k.ended]),
    [["claude:kept-mark", "end", 5000, "finished"]],
    "the mark is kept as the log gave it",
  );
  const at = first.file(log.file);
  assert.equal(at.offset, at.size, "the log is read to its end all the same");
  // Its process is gone, and the log is read through: still nothing is concluded, because the log did say.
  first.clock.t = T + 5 * MIN;
  first.records.filesRead([log.file]);
  assert.equal(readThrough(first.db, "claude:kept-mark"), T, "with a mark waiting for its record, the turn history is not current");
  for (let n = 0; n < 4; n++) assert.deepEqual(await first.reconcile(), []);
  assert.deepEqual(turns(first.db), [[1000, null, null]]);
  // More of the log is read while the write keeps failing: nothing stalls, and the order is kept.
  log.prompt(T + 10 * MIN);
  first.read();
  assert.equal(first.file(log.file).offset, first.file(log.file).size);
  assert.deepEqual(turns(first.db), [[1000, null, null]]);
  first.db.close(); // the engine stops

  const again = wired(ledger, T + 60 * MIN, "claude:kept-mark");
  again.read(); // the log hasn't changed: the engine doesn't read it again
  again.clock.t = T + 61 * MIN;
  for (let n = 0; n < 4; n++) assert.deepEqual(await again.reconcile(), []);
  assert.deepEqual(turns(again.db), [[1000, null, null]], "a write that fails for good leaves the turn open, not interrupted");
  // The write works again: the marks are applied, in the order the log had them.
  assert.equal(readThrough(again.db, "claude:kept-mark"), T);
  again.db.exec("DROP TRIGGER stop_between");
  await again.reconcile();
  assert.deepEqual(turns(again.db), [
    [1000, 5000, "finished"],
    [10 * MIN, null, null],
  ]);
  assert.equal(readThrough(again.db, "claude:kept-mark"), T + 61 * MIN, "current again once the marks are recorded");
  assert.deepEqual(turnsBetween(again.db, "claude:kept-mark", T, T + 5000)[0].claims, ["c-kept"]);
  assert.equal((again.db.prepare("SELECT COUNT(*) AS n FROM turn_marks WHERE waiting = 1").get() as any).n, 0);
  again.db.close();
});

test("a mark that can be neither recorded nor kept stops the log's offset there: the read is made again, and nothing is skipped", async (context) => {
  const log = claudeLog("unkept-mark");
  const live = wired(join(root, "unkept-mark.db"), T);
  const said = context.mock.method(console, "error", () => {});
  log.prompt(T + 1000);
  live.read();
  claimFor(live.db, "c-unkept", "claude:unkept-mark", T + 2000);
  live.db.exec(`
    CREATE TRIGGER stop_between BEFORE INSERT ON turn_record_claims BEGIN SELECT RAISE(ABORT, 'stopped here'); END;
    CREATE TRIGGER stop_keeping BEFORE INSERT ON turn_marks BEGIN SELECT RAISE(ABORT, 'and here'); END;
  `);
  const before = live.file(log.file);
  log.duration(T + 5000);
  live.clock.t = T + MIN;
  for (let n = 0; n < 3; n++) live.read(); // each pass tries once, and goes on to the other files
  assert.deepEqual(live.file(log.file), before, "the offset doesn't pass the mark");
  assert.equal(readThrough(live.db, "claude:unkept-mark"), T, "a read that failed doesn't count as reading the log through");
  assert.equal(lastTurn(live.db, "claude:unkept-mark")?.ended, null);
  assert.ok(said.mock.callCount() >= 3, "each failed read is reported");
  live.db.exec("DROP TRIGGER stop_between; DROP TRIGGER stop_keeping");
  live.read();
  assert.equal(readThrough(live.db, "claude:unkept-mark"), T + MIN);
  const turn = lastTurn(live.db, "claude:unkept-mark");
  assert.deepEqual([turn?.endedAt, turn?.ended, turn?.claims], [T + 5000, "finished", ["c-unkept"]]);
  live.db.close();
});

/** Stands in for the git work of the file-change tracker. Returns how many snapshots were begun. */
function stubSnapshots(context: any, wait: () => Promise<unknown> | undefined = () => undefined) {
  let taken = 0;
  context.mock.method(WorkspaceSnapshots.prototype, "snapshot", async () => {
    const tree = `tree-${++taken}`;
    const held = wait();
    if (held) await held;
    return tree;
  });
  context.mock.method(WorkspaceSnapshots.prototype, "diff", async () => [{ status: "M", path: "a.txt", binary: false, added: 1, removed: 0 }]);
  context.mock.method(WorkspaceSnapshots.prototype, "tidy", () => {});
  return () => taken;
}

test("a read of the log that is undone starts no file-change measurement: however often it is made again, one turn has one row", async (context) => {
  const taken = stubSnapshots(context);
  context.mock.method(console, "error", () => {}); // each failed read is reported
  const log = claudeLog("undone-read");
  const live = wired(join(root, "undone-read.db"), T);
  const cwd = join(root, "ws-undone");
  mkdirSync(cwd, { recursive: true });
  live.db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES ('claude:undone-read', 'claude', 'undone-read', ?)").run(cwd);
  const spans = () => turnChangesOf(live.db, "claude:undone-read").map((c) => [c.turnAt - T, c.endAt - T]);
  const records = () =>
    rows(live.db)
      .filter((r) => r.session === "claude:undone-read")
      .map((r) => [r.started_at - T, r.ended_at && r.ended_at - T, r.changes]);
  live.clock.t = T + 7000;

  // One read holds a whole turn, then a prompt that can be neither recorded nor kept: the read is undone, twice.
  live.db.exec(`
    CREATE TRIGGER stop_record BEFORE INSERT ON turn_records WHEN NEW.started_at = ${T + 6000} BEGIN SELECT RAISE(ABORT, 'stopped here'); END;
    CREATE TRIGGER stop_keeping BEFORE INSERT ON turn_marks WHEN NEW.waiting = 1 BEGIN SELECT RAISE(ABORT, 'and here'); END;
  `);
  log.prompt(T + 1000);
  log.duration(T + 5000);
  log.prompt(T + 6000);
  for (let n = 0; n < 2; n++) {
    live.read();
    await live.tracker.settled();
  }
  assert.deepEqual([records(), spans(), taken()], [[], [], 0], "nothing is stored, and nothing was begun");
  live.db.exec("DROP TRIGGER stop_record; DROP TRIGGER stop_keeping");
  live.read();
  await live.tracker.settled();
  assert.deepEqual(spans(), [[1000, 5000]], "one row for the one turn");
  // The turn began and ended in one read, so nothing of it was measured. The open one is being measured.
  assert.deepEqual(records(), [
    [1000, 5000, "none"],
    [6000, null, "pending"],
  ]);

  // The read fails at its very last write instead, after every mark in it was recorded.
  live.db.exec("CREATE TRIGGER stop_offset BEFORE UPDATE OF offset ON files BEGIN SELECT RAISE(ABORT, 'stopped here'); END");
  log.duration(T + 9000);
  log.prompt(T + 20_000);
  log.duration(T + 30_000);
  const before = taken();
  for (let n = 0; n < 3; n++) {
    live.read();
    await live.tracker.settled();
  }
  assert.deepEqual([spans(), taken()], [[[1000, 5000]], before]);
  live.db.exec("DROP TRIGGER stop_offset");
  live.read();
  await live.tracker.settled();
  assert.deepEqual(spans(), [
    [1000, 5000],
    [6000, 9000],
    [20_000, 30_000],
  ]);
  assert.deepEqual(
    records().map((r) => r[2]),
    ["none", "recorded", "none"],
  );
  live.db.close();
});

test("a mark the file-change tracker couldn't take is given to it again, in its order, and undoes no read of the log", async () => {
  const db = openDb(":memory:");
  const engine = new Engine(db, []);
  const { records } = recorder(db);
  const got: string[] = [];
  let broken = true;
  const failures: unknown[] = [];
  const reconcile = followTurns(
    engine,
    records,
    {
      onTurn(e) {
        if (broken) throw new Error("not now");
        got.push(`${e.phase} ${e.at! - T}`);
      },
      end: () => {},
    },
    (error) => failures.push(error),
  );
  const give = (...marks: Array<ReturnType<typeof mark>>) => {
    for (const m of marks) engine.emit("turn", m);
    engine.emit("turns", marks);
  };
  give(mark("s1", "start", T + 1000), mark("s1", "end", T + 2000, "finished"));
  assert.equal(failures.length, 1, "the failure is told, not thrown into the engine's pass");
  assert.equal(lastTurn(db, "claude:s1")?.ended, "finished", "the turn is recorded all the same");
  broken = false;
  give(mark("s1", "start", T + 9000));
  assert.deepEqual(got, ["start 1000", "end 2000", "start 9000"]);
  // With no more marks to come, the next check of the open turns gives it what it couldn't take.
  broken = true;
  give(mark("s1", "end", T + 9500, "finished"));
  broken = false;
  await reconcile();
  assert.deepEqual(got.slice(3), ["end 9500"]);
});

test("a whole last line with no newline is read as it stands: an agent that died before the newline still ended its turn", async () => {
  const log = claudeLog("bare-end");
  const live = wired(join(root, "bare-end.db"), T, "claude:bare-end", "claude:torn-end");
  log.prompt(T + 1000);
  live.read();
  // The turn's end is written whole, and its writer is gone before the newline. The file never changes again.
  appendFileSync(log.file, JSON.stringify({ sessionId: "bare-end", type: "system", subtype: "turn_duration", timestamp: iso(T + 2 * MIN), durationMs: 1 }));
  live.read();
  const turn = lastTurn(live.db, "claude:bare-end");
  assert.deepEqual([turn?.ended, turn?.endedAt], ["finished", T + 2 * MIN]);
  assert.equal(live.file(log.file).heard, live.file(log.file).size);
  // That is the turn records' reading alone. The session's own row, which messaging reads, waits for the newline as ever.
  const updated = () => (live.db.prepare("SELECT updated_at AS at FROM sessions WHERE key = 'claude:bare-end'").get() as any).at;
  assert.deepEqual([live.file(log.file).offset < live.file(log.file).size, updated()], [true, T + 1000]);
  live.clock.t = T + 32 * 24 * 60 * MIN;
  for (let n = 0; n < 3; n++) assert.deepEqual(await live.reconcile(), []);
  assert.equal(lastTurn(live.db, "claude:bare-end")?.ended, "finished");
  live.clock.t = T + 5 * MIN;
  // If the newline does come, with more after it, the line isn't read a second time.
  appendFileSync(log.file, "\n");
  log.prompt(T + 3 * MIN);
  live.read();
  assert.deepEqual(
    rows(live.db)
      .filter((r) => r.session === "claude:bare-end")
      .map((r) => [r.started_at, r.ended_at, r.ended]),
    [
      [T + 1000, T + 2 * MIN, "finished"],
      [T + 3 * MIN, null, null],
    ],
  );
  // A line still being written is not whole: it is left for the next pass, and read once.
  appendFileSync(log.file, '{"sessionId":"bare-end","type":"system","subtype":"turn_duration","timestamp":"' + iso(T + 4 * MIN) + '"');
  live.read();
  assert.equal(lastTurn(live.db, "claude:bare-end")?.ended, null);
  appendFileSync(log.file, ',"durationMs":1}\n');
  live.read();
  assert.deepEqual([lastTurn(live.db, "claude:bare-end")?.ended, lastTurn(live.db, "claude:bare-end")?.endedAt], ["finished", T + 4 * MIN]);

  // A writer killed mid-line leaves a torn last line. It holds no mark and never will: the log is read.
  const torn = claudeLog("torn-end");
  torn.prompt(T + 1000);
  appendFileSync(torn.file, '{"sessionId":"torn-end","type":"system","subtype":"turn_dur');
  live.read();
  live.clock.t += 20_000;
  await live.reconcile();
  const closed = await live.reconcile();
  assert.deepEqual(
    closed.map((t) => [t.session, t.ended]),
    [["claude:torn-end", "interrupted"]],
  );
  live.db.close();
});

test("a line longer than the reader's chunk hides nothing after it: the end mark behind it is read, and the turn finished", async () => {
  const log = claudeLog("long-line");
  const live = wired(join(root, "long-line.db"), T, "claude:long-line", "claude:long-torn");
  log.prompt(T + 1000);
  live.read();
  // One line of more than a chunk, then the turn's end, written together.
  const long = JSON.stringify({ sessionId: "long-line", type: "progress", data: "x".repeat(CHUNK + 4096) });
  appendFileSync(
    log.file,
    `${long}\n${JSON.stringify({ sessionId: "long-line", type: "system", subtype: "turn_duration", timestamp: iso(T + 2 * MIN), durationMs: 1 })}\n`,
  );
  live.read();
  assert.equal(live.file(log.file).heard, live.file(log.file).size, "listened to its end in one pass");
  assert.deepEqual([lastTurn(live.db, "claude:long-line")?.ended, lastTurn(live.db, "claude:long-line")?.endedAt], ["finished", T + 2 * MIN]);
  live.clock.t = T + 5 * MIN;
  for (let n = 0; n < 3; n++) assert.deepEqual(await live.reconcile(), []);
  assert.equal(lastTurn(live.db, "claude:long-line")?.ended, "finished");

  // The same when the long line comes first and the end a pass later, and when two long lines stand in a row.
  log.prompt(T + 10 * MIN);
  appendFileSync(log.file, `${long}\n${long}\n`);
  live.read();
  assert.equal(live.file(log.file).heard, live.file(log.file).size);
  log.duration(T + 11 * MIN);
  live.read();
  assert.deepEqual([lastTurn(live.db, "claude:long-line")?.ended, lastTurn(live.db, "claude:long-line")?.endedAt], ["finished", T + 11 * MIN]);

  // A long line its writer never finished is a torn tail, whatever its length: the log is read, and the turn interrupted.
  const cut = claudeLog("long-torn");
  cut.prompt(T + 1000);
  appendFileSync(cut.file, long.slice(0, CHUNK + 2048));
  live.read();
  live.clock.t += 20_000;
  await live.reconcile();
  const closed = await live.reconcile();
  assert.deepEqual(
    closed.map((t) => [t.session, t.ended]),
    [["claude:long-torn", "interrupted"]],
  );
  live.db.close();
});

/** Codex's rollout of one task, to be read at the engine's own chunk. */
function rollout(id: string) {
  const file = join(root, "codex", "sessions", "2026", "12", "20", `rollout-2026-12-20T12-00-00-${id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const event = (at: number, payload: object) => JSON.stringify({ timestamp: iso(at), type: "event_msg", payload }) + "\n";
  appendFileSync(file, JSON.stringify({ timestamp: iso(T), type: "session_meta", payload: { id, timestamp: iso(T), cwd: "C:\\work" } }) + "\n");
  return {
    file,
    start: (at: number, turn: string) => appendFileSync(file, event(at, { type: "task_started", turn_id: turn })),
    end: (at: number, turn: string, extra: object = {}) => appendFileSync(file, event(at, { type: "task_complete", turn_id: turn, ...extra })),
  };
}

test("an end mark in a line longer than the reader's chunk is read: a finished turn is never taken for one cut off", async () => {
  const log = rollout("0190cccc-0000-7ccc-8ddd-000000000001");
  const key = "codex:0190cccc-0000-7ccc-8ddd-000000000001";
  const live = wiredFor([codex], join(root, "long-mark.db"), T, key);
  log.start(T + 1000, "t1");
  live.read();
  // The turn's reply is written in its end mark, and is longer than a chunk. The next task follows, all in one read.
  log.end(T + 5000, "t1", { last_agent_message: `${"x".repeat(CHUNK)} "quoted" \\ \u00e9\n`.repeat(2) });
  log.start(T + 6000, "t2");
  live.clock.t = T + 7000;
  live.read();
  const turns = () => turnsBetween(live.db, key, T, T + 60 * MIN).map((t) => [t.startedAt - T, t.endedAt && t.endedAt - T, t.ended]);
  assert.deepEqual(turns(), [
    [1000, 5000, "finished"],
    [6000, null, null],
  ]);
  assert.equal(readThrough(live.db, key), T + 7000);
  // Such a line half written is waited for, and read once it is whole.
  const long = JSON.stringify({ timestamp: iso(T + 9000), type: "event_msg", payload: { type: "task_complete", turn_id: "t2", last: "y".repeat(CHUNK * 2) } });
  appendFileSync(log.file, long.slice(0, CHUNK + 100));
  live.read();
  appendFileSync(log.file, long.slice(CHUNK + 100, CHUNK * 2 - 50));
  live.read();
  assert.equal(lastTurn(live.db, key)?.ended, null);
  appendFileSync(log.file, long.slice(CHUNK * 2 - 50)); // whole, and its writer is gone before the newline
  live.clock.t = T + 9500;
  live.read();
  assert.deepEqual(turns()[1], [6000, 9000, "finished"]);
  assert.equal(readThrough(live.db, key), T + 9500);
  live.db.close();
  rmSync(log.file);
});

test("a line that can't be read however it is cut may have held the turn's end: the turn ends unknown, and nothing is read through past it", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000002";
  const key = `codex:${id}`;
  const log = rollout(id);
  const ledger = join(root, "passed-over.db");
  let live = wiredFor([codex], ledger, T);
  log.start(T + 1000, "t1");
  live.clock.t = T + 2000;
  live.read();
  assert.equal(readThrough(live.db, key), T + 2000);
  // Nothing in it is long: there is only too much of it.
  log.end(T + 5000, "t1", { rows: Array(CHUNK / 2 + 10).fill(1) });
  appendFileSync(log.file, JSON.stringify({ timestamp: iso(T + 5001), type: "event_msg", payload: { type: "agent_message" } }) + "\n");
  live.clock.t = T + 6000;
  live.read();
  assert.equal(live.file(log.file).heard, live.file(log.file).size, "the log is listened to behind it");
  assert.deepEqual([lastTurn(live.db, key)?.ended, readThrough(live.db, key)], [null, T + 2000]);
  live.db.close();
  // The engine starts again, and Codex is gone: what the log said of the turn's end isn't known, and that is known.
  live = wiredFor([codex], ledger, T + 10 * MIN, key);
  live.read();
  live.clock.t += 20_000;
  await live.reconcile();
  const [first] = await live.reconcile();
  assert.deepEqual([first?.startedAt, first?.ended], [T + 1000, "unknown"]);
  // A turn that begins later isn't in doubt, and its own process going cuts it off.
  log.start(T + 11 * MIN, "t2");
  live.clock.t = T + 12 * MIN;
  live.read();
  live.clock.t += 20_000;
  await live.reconcile();
  const [second] = await live.reconcile();
  assert.deepEqual([second?.startedAt, second?.ended], [T + 11 * MIN, "interrupted"]);
  assert.equal(readThrough(live.db, key), T + 2000, "the log still has a line nobody read");
  live.db.close();
  rmSync(log.file);
});

test("the rest of a long line an older engine had skipped the start of was read by nobody: nothing is read through past it", () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000003";
  const key = `codex:${id}`;
  const log = rollout(id);
  for (const [n, rest] of [CHUNK / 2, CHUNK * 2].entries()) {
    const live = wiredFor([codex], join(root, `left-off-${n}.db`), T, key);
    rmSync(log.file);
    rollout(id).start(T + 1000, "t1");
    live.read();
    const start = live.file(log.file).offset;
    log.end(T + 5000, "t1", { last_agent_message: "x".repeat(CHUNK + rest) });
    log.start(T + 6000, "t2");
    // Where main's reader left off: a chunk into the line, with the rest of the log unread.
    live.db.prepare("UPDATE files SET offset = ?, size = ? WHERE path = ?").run(start + CHUNK, start + CHUNK, log.file);
    const before = readThrough(live.db, key);
    live.clock.t = T + 7000;
    live.read();
    assert.equal(lastTurn(live.db, key)?.startedAt, T + 6000, "the log is read on behind it");
    assert.equal(readThrough(live.db, key), before);
    live.db.close();
  }
  rmSync(log.file);
});

test("a line of any length is the record it holds, with its long texts cut between characters, whatever pieces it comes in", () => {
  const keep = 64;
  const text = 'a"\\\n\u0007\u00e9 \u20ac😀/'.repeat(40);
  for (let shift = 0; shift < 24; shift++) {
    const value = { type: "x", ["k".repeat(shift)]: [1.5e3, null, true, { deep: "s".repeat(shift) + text, after: "ok" }], "😀": text, end: { at: 7 } };
    // As JSON.stringify writes it, and with every character of the texts that can be escaped written so.
    const plain = JSON.stringify(value, null, shift % 3);
    const line = plain.replaceAll("\n", " ");
    for (const json of [line, line.replaceAll(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)]) {
      const bytes = Buffer.from(`${json}\nnext`);
      for (const size of [1, 7, 4096]) {
        const read = new LongLine(4096, keep);
        let end = -1;
        for (let at = 0; end < 0; at += size) {
          assert.equal(read.whole, false, "not whole before its last character");
          const got = read.take(bytes.subarray(at, at + size));
          if (got >= 0) end = at + got;
          else if (at + size >= bytes.length - 5) break;
        }
        if (end >= 0) assert.equal(bytes.toString("utf8", end), "next");
        assert.ok(read.whole);
        const cut = JSON.parse(read.record!);
        const [, , , { deep, after }] = cut["k".repeat(shift)];
        assert.deepEqual([cut.type, after, cut.end], ["x", "ok", { at: 7 }]);
        for (const [short, full] of [
          [deep, "s".repeat(shift) + text],
          [cut["😀"], text],
        ]) {
          // (A character written as two escapes may lose the second: half of it is left, and it is the last.)
          assert.ok(full.startsWith(short) && short.length >= 10 && Buffer.byteLength(JSON.stringify(short)) <= keep + 16, short);
        }
      }
    }
  }
  // Too much of it, even cut: it is whole, and there is no record. Cut short, or something else: it isn't whole.
  const many = new LongLine(100, keep);
  many.take(Buffer.from(JSON.stringify(Array(100).fill(1))));
  assert.deepEqual([many.whole, many.record], [true, undefined]);
  for (const broken of ['{"a":"b', '{"a":{"b":1}', '{"a":"b\\"}', "", "words"]) {
    const line = new LongLine(100, keep);
    line.take(Buffer.from(broken));
    assert.equal(line.whole, false, broken);
  }
});

test("read to its end is what the reader consumed: whole lines it hasn't taken, behind a torn one or alone, close nothing", async () => {
  const db = openDb(":memory:");
  const { records, clock, says } = recorder(db);
  const end = JSON.stringify({ sessionId: "x", type: "system", subtype: "turn_duration", timestamp: iso(T + MIN), durationMs: 1 });
  // What a reader that stopped early would leave: the log's size and time as they are, and an offset short of its end.
  const unread = (id: string, text: string, offset: number) => {
    const path = join(root, `${id}.jsonl`);
    writeFileSync(path, text);
    const st = statSync(path);
    db.prepare("INSERT INTO files (path, agent, offset, size, mtime) VALUES (?, 'claude', ?, ?, ?)").run(path, offset, st.size, st.mtimeMs);
    db.prepare("INSERT INTO sessions (key, agent, session_id) VALUES (?, 'claude', ?)").run(`claude:${id}`, id);
    itsLog(db, `claude:${id}`, path);
    records.onTurn(mark(id, "start", T));
    says.set(`claude:${id}`, "gone");
  };
  unread("behind-junk", `{"cut":"off mid li\n${end}\n`, 0); // the rest of a line, then a whole line
  unread("two-lines", `{}\n${end}\n{"more":1}\n`, 3);
  unread("whole-no-newline", `{}\n${end}`, 3); // a whole line with no newline, not taken
  unread("only-torn", '{}\n{"cut":"off mid li', 3);
  unread("blank-tail", "{}\n  \r", 3); // nothing but blanks, and no newline: no line is left
  clock.t = T + 5 * MIN;
  await records.reconcile();
  const closed = await records.reconcile();
  assert.deepEqual(closed.map((t) => [t.session, t.ended]).sort(), [
    ["claude:blank-tail", "interrupted"],
    ["claude:only-torn", "interrupted"],
  ]);
  for (let n = 0; n < 3; n++) assert.deepEqual(await records.reconcile(), []);
  for (const id of ["behind-junk", "two-lines", "whole-no-newline"]) assert.equal(lastTurn(db, `claude:${id}`)?.ended, null, id);
});

test("read through: noted per session only when a read reached the log's true end, kept over a restart, and never moved by a read that stopped short", async () => {
  const log = claudeLog("through");
  const ledger = join(root, "through.db");
  const live = wired(ledger, T);
  const through = () => readThrough(live.db, "claude:through");
  assert.equal(through(), null, "no log is known yet");
  log.prompt(T + 1000);
  live.clock.t = T + 2000;
  live.read();
  assert.equal(through(), T + 2000, "a whole read");
  // A quiet log isn't read again, and the time is a read's: it stays.
  live.clock.t = T + 3000;
  live.read();
  assert.equal(through(), T + 2000);
  // A last line cut short is the log's true end: all that can be read is read.
  appendFileSync(log.file, '{"sessionId":"through","type":"assistant","timestamp":"' + iso(T + 4000) + '","mess');
  live.clock.t = T + 5000;
  live.read();
  assert.equal(through(), T + 5000);
  appendFileSync(log.file, 'age":{"role":"assistant","content":[]}}\n{"sessionId":"through","type":"system","subtype":"turn_dur');
  live.clock.t = T + 6000;
  live.read();
  assert.equal(through(), T + 6000, "read up to a line cut short");

  // A reader that stopped at its chunk limit: a line longer than a chunk, the turn's end behind it, and the offset
  // one chunk on. The file's size and time are the ones it saw, so nothing reads the file again.
  const stopped = claudeLog("through-stopped");
  stopped.prompt(T + 1000);
  live.clock.t = T + 7000;
  live.read();
  assert.equal(readThrough(live.db, "claude:through-stopped"), T + 7000);
  const at = live.file(stopped.file).offset;
  appendFileSync(stopped.file, `${JSON.stringify({ sessionId: "through-stopped", type: "progress", data: "x".repeat(CHUNK + 4096) })}\n`);
  stopped.duration(T + 2 * MIN);
  const st = statSync(stopped.file);
  live.db.prepare("UPDATE files SET offset = ?, size = ?, mtime = ? WHERE path = ?").run(at + CHUNK, st.size, st.mtimeMs, stopped.file);
  live.clock.t = T + 8000;
  live.read();
  live.records.filesRead([stopped.file]); // as after a pass that stored something of this session
  assert.equal(readThrough(live.db, "claude:through-stopped"), T + 7000, "not moved by a read that stopped short");
  // This engine reads on past such a line, and takes what stands behind it. What the line said nobody read, since
  // its beginning was skipped: the time never passes it.
  appendFileSync(stopped.file, "\n");
  live.clock.t = T + 9000;
  live.read();
  assert.equal(lastTurn(live.db, "claude:through-stopped")?.ended, "unknown", "the line may have been another prompt, and the end that one's");
  assert.equal(readThrough(live.db, "claude:through-stopped"), T + 7000);

  // A log that can't be read, one that is gone, and a session with no log: nothing is noted, and nothing is thrown.
  const bad = join(root, "through-unreadable.jsonl.zst");
  writeFileSync(bad, "not a compressed log");
  const badAt = statSync(bad);
  live.db.prepare("INSERT INTO files (path, agent, offset, size, mtime) VALUES (?, 'claude', 0, ?, ?)").run(bad, badAt.size, badAt.mtimeMs);
  itsLog(live.db, "claude:through-bad", bad);
  live.db.prepare("INSERT INTO files (path, agent, offset, size, mtime) VALUES (?, 'claude', 5, 5, 1)").run(join(root, "through-gone.jsonl"));
  itsLog(live.db, "claude:through-gone", join(root, "through-gone.jsonl"));
  live.clock.t = T + 10_000;
  live.records.filesRead([bad, join(root, "through-gone.jsonl"), join(root, "never-seen.jsonl"), log.file]);
  for (const id of ["through-bad", "through-gone", "never-seen"]) assert.equal(readThrough(live.db, `claude:${id}`), null, id);
  assert.equal(through(), T + 10_000, "the session after the ones that couldn't be looked at is still noted");
  live.db.close();

  // A restart keeps it. It is the time of the last read that got there, also after the clock was set back: the newer
  // time would say of what is written from now on that it was read.
  const again = wired(ledger, T + 60 * MIN);
  assert.equal(readThrough(again.db, "claude:through"), T + 10_000);
  assert.equal(readThrough(again.db, "claude:through-stopped"), T + 7000);
  again.clock.t = T + 5000;
  again.records.filesRead([log.file]);
  assert.equal(readThrough(again.db, "claude:through"), T + 5000);
  again.db.close();
});

test("read through is the session's own log's: a sub-agent's log never moves it, and holds it back while it has text that nobody read", () => {
  const log = claudeLog("with-helper");
  const live = wired(join(root, "with-helper.db"), T);
  const through = () => {
    const at = readThrough(live.db, "claude:with-helper");
    return at && at - T;
  };
  /** Whether a look at the session's logs, now, finds all of them read. */
  const looked = () => live.records.readNow(["claude:with-helper"]).size === 1;
  const helper = join(dirname(log.file), "with-helper", "subagents", "agent-a1.jsonl");
  mkdirSync(dirname(helper), { recursive: true });
  const line = (v: object) => `${JSON.stringify({ sessionId: "with-helper", isSidechain: true, agentId: "a1", type: "progress", ...v })}\n`;
  const read = (at: number) => {
    live.clock.t = T + at;
    live.read();
    return through();
  };
  log.prompt(T + 1000);
  assert.equal(read(2000), 2000);
  writeFileSync(helper, line({ timestamp: iso(T + 50_000) }));
  assert.equal(read(52_000), 2000, "nothing of the session's own log was read");
  log.notification(T + 53_000);
  assert.deepEqual([read(54_000), looked()], [54_000, true]);
  // A line of the sub-agent's that can't be read at all: what it says isn't known, so nothing after it is read through.
  appendFileSync(helper, line({ timestamp: iso(T + 55_000), rows: Array(CHUNK / 2 + 10).fill(1) }));
  assert.equal(read(56_000), 54_000);
  log.duration(T + 57_000);
  assert.deepEqual([read(58_000), looked()], [54_000, false], "the time by which all of both had been read");
  assert.deepEqual([lastTurn(live.db, "claude:with-helper")?.ended, lastTurn(live.db, "claude:with-helper")?.endedAt], ["finished", T + 57_000]);
  // Of a second one nothing can be read yet: nobody knows how far back that reaches.
  const second = join(dirname(helper), "agent-a2.jsonl");
  writeFileSync(second, line({ timestamp: iso(T + 59_000) }));
  live.engine.discover();
  assert.equal(through(), null);
  rmSync(helper);
  assert.equal(looked(), false, "the second one, still unread");
  log.prompt(T + 60_000);
  assert.deepEqual([read(61_000), looked()], [61_000, true]);
  live.db.close();
});

/** Each agent's log of a session, somewhere it can move away from and come back to, as its client does it. */
function movable(id: string) {
  const jsonl = (path: string, lines: object[]) => {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  };
  const renamed = (home: string, away: string) => ({
    home,
    away,
    leave() {
      mkdirSync(dirname(away), { recursive: true });
      renameSync(home, away);
    },
    back: () => renameSync(away, home),
  });
  const update = (at: number, sessionUpdate: string, extra: object = {}) => ({
    method: "session/update",
    params: { sessionId: id, update: { sessionUpdate, ...extra }, _meta: { agentTimestampMs: at } },
  });
  // Codex moves an archived thread's rollout, and moves it back when it is restored.
  const rollout = `rollout-2026-12-20T12-00-00-${id}.jsonl`;
  const codexLog = renamed(join(root, "codex", "sessions", "2026", "12", "20", rollout), join(root, "codex", "archived_sessions", rollout));
  // Claude Code and Grok keep a session's log under a folder named for its project.
  const claudeLog = renamed(join(root, "claude", "projects", "moved-from", `${id}.jsonl`), join(root, "claude", "projects", "moved-to", `${id}.jsonl`));
  const grokHome = join(root, "grok", "sessions", "moved-from", id);
  const grokAway = join(root, "grok", "sessions", "moved-to", id);
  // The DeepSeek Harness writes a session that goes cold as a compressed copy beside it, and expands it for use.
  const dsh = join(root, "dsh", "sessions", "ws", id, "session.v4.jsonl");
  return [
    {
      agent: codex,
      ...codexLog,
      head: [{ timestamp: iso(T), type: "session_meta", payload: { id, timestamp: iso(T), cwd: "C:\\work" } }],
      start: (at: number, n: number) => ({ timestamp: iso(at), type: "event_msg", payload: { type: "task_started", turn_id: `t${n}` } }),
      end: (at: number, n: number) => ({ timestamp: iso(at), type: "event_msg", payload: { type: "task_complete", turn_id: `t${n}` } }),
      other: (at: number) => ({ timestamp: iso(at), type: "event_msg", payload: { type: "agent_message" } }),
      jsonl,
    },
    {
      agent: claude,
      ...claudeLog,
      head: [],
      start: (at: number, _n: number) => ({ sessionId: id, type: "user", timestamp: iso(at), message: { role: "user", content: "go" } }),
      end: (at: number, _n: number) => ({ sessionId: id, type: "system", subtype: "turn_duration", timestamp: iso(at), durationMs: 1 }),
      other: (at: number) => ({ sessionId: id, type: "progress", timestamp: iso(at) }),
      jsonl,
    },
    {
      agent: grok,
      home: join(grokHome, "updates.jsonl"),
      away: join(grokAway, "updates.jsonl"),
      leave() {
        mkdirSync(dirname(grokAway), { recursive: true });
        renameSync(grokHome, grokAway);
      },
      back: () => renameSync(grokAway, grokHome),
      head: [],
      start: (at: number, _n: number) => update(at, "user_message_chunk", { content: { type: "text", text: "x" } }),
      end: (at: number, _n: number) => update(at, "turn_completed", { stop_reason: "end_turn" }),
      other: (at: number) => update(at, "agent_message_chunk"),
      jsonl,
    },
    {
      agent: deepseek,
      home: dsh,
      away: `${dsh}.zstd`,
      leave() {
        writeFileSync(`${dsh}.zstd`, zstdCompressSync(readFileSync(dsh)));
        rmSync(dsh);
      },
      back() {
        writeFileSync(dsh, this.text!);
        rmSync(`${dsh}.zstd`);
      },
      text: undefined as Buffer | undefined,
      head: [{ type: "session", version: 4, id, cwd: "C:\\work", createdAt: T }],
      start: (at: number, n: number) => ({ type: "turn/start", seq: n * 2, time: at, data: { turn: n } }),
      end: (at: number, n: number) => ({ type: "turn/end", seq: n * 2 + 1, time: at, data: { turn: n, reason: { kind: "completed" } } }),
      other: (at: number) => ({ type: "note", seq: 99, time: at, data: {} }),
      jsonl,
    },
  ];
}

test("a log that moves away and comes back is its session's log again, for every agent: a turn left open in it closes once its process is gone", async () => {
  for (const way of ["comes back with a new turn", "comes back unchanged", "comes back while the engine is down"] as const) {
    const id = `moved-${way.replaceAll(" ", "-")}`;
    for (const log of movable(id)) {
      const key = `${log.agent.id}:${id}`;
      const says = `${log.agent.name}, ${way}`;
      const ledger = join(root, `${log.agent.id}-${id}.db`);
      let live = wiredFor([log.agent], ledger, T, key);
      const turns = () => turnsBetween(live.db, key, 0, Number.MAX_SAFE_INTEGER).map((t) => [t.startedAt - T, t.endedAt && t.endedAt - T, t.ended]);
      const grows = way === "comes back with a new turn";
      log.jsonl(log.home, [...log.head, log.start(T + 1000, 1), ...(grows ? [log.end(T + 5000, 1)] : [])]);
      live.read();
      if ("text" in log) log.text = readFileSync(log.home);

      log.leave();
      live.read();
      live.read();
      assert.ok(live.file(log.away).heard > 0, `${says}: the log is read from its new place`);
      assert.equal(turns().length, 1, `${says}: and its turn is still one`);
      if (way === "comes back while the engine is down") {
        live.db.close();
        log.back();
        live = wiredFor([log.agent], ledger, T, key);
      } else log.back();
      if (grows) log.jsonl(log.home, [log.start(T + 60_000, 2)]);
      live.clock.t = T + 2 * MIN;
      live.read();
      // (One that comes back as it was isn't read again: the time stays that of its last read. The Harness writes it anew.)
      assert.equal(readThrough(live.db, key), grows || log.agent === deepseek ? T + 2 * MIN : T, `${says}: and it was read to its end`);

      live.clock.t = T + 5 * MIN;
      await live.reconcile();
      assert.equal((await live.reconcile()).length, 1, `${says}: the open turn is closed`);
      const open = grows ? 60_000 : 1000;
      assert.deepEqual(turns(), [...(grows ? [[1000, 5000, "finished"]] : []), [open, 5 * MIN, "interrupted"]], says);

      // Away once more, with what was added since: the log follows again.
      if ("text" in log) log.text = readFileSync(log.home);
      log.leave();
      live.read();
      live.read();
      assert.equal(turns().length, grows ? 2 : 1, `${says}: no turn is recorded twice`);
      live.db.close();
    }
  }
});

test("of two copies of a session's log, the one that grows is its log", async () => {
  // DeepSeek's compressed copy can stand beside the log for a while; a rollout can be copied by hand.
  for (const log of movable("two-copies")) {
    const key = `${log.agent.id}:two-copies`;
    const live = wiredFor([log.agent], join(root, `${log.agent.id}-two-copies.db`), T, key);
    log.jsonl(log.home, [...log.head, log.start(T + 1000, 1), log.end(T + 5000, 1)]);
    live.read();
    mkdirSync(dirname(log.away), { recursive: true });
    const text = readFileSync(log.home);
    writeFileSync(log.away, log.away.endsWith(".zstd") ? zstdCompressSync(text) : text);
    live.read();
    log.jsonl(log.home, [log.start(T + 60_000, 2)]);
    live.read();
    live.clock.t = T + 5 * MIN;
    await live.reconcile();
    assert.equal((await live.reconcile()).length, 1, `${log.agent.name}: its open turn is closed on its own log's word`);
    live.db.close();
  }
});

test("a copy of a session's log that was read and is gone again leaves the session its own log, and its open turn can be closed", async () => {
  for (const log of movable("gone-copy")) {
    const key = `${log.agent.id}:gone-copy`;
    const live = wiredFor([log.agent], join(root, `${log.agent.id}-gone-copy.db`), T, key);
    log.jsonl(log.home, [...log.head, log.start(T + 1000, 1)]);
    live.read();
    mkdirSync(dirname(log.away), { recursive: true });
    const text = readFileSync(log.home);
    writeFileSync(log.away, log.away.endsWith(".zstd") ? zstdCompressSync(text) : text);
    live.read();
    rmSync(log.away);
    live.clock.t = T + MIN;
    live.read(); // nothing was written to the log itself
    assert.equal(readThrough(live.db, key), T, `${log.agent.name}: that log was read to its end`);
    await live.reconcile();
    live.clock.t += 20_000;
    assert.deepEqual(
      (await live.reconcile()).filter((t) => t.session === key).map((t) => t.ended),
      ["interrupted"],
      log.agent.name,
    );
    live.db.close();
  }
});

test("one session that can't be looked at doesn't stop the others: an unreadable log, a write that fails", async () => {
  const db = openDb(":memory:");
  const { records, clock, says } = recorder(db);
  // A compressed log that can't be decoded: looking at what the engine consumed of it throws.
  const bad = join(root, "unreadable.jsonl.zst");
  writeFileSync(bad, "not a compressed log");
  const st = statSync(bad);
  db.prepare("INSERT INTO files (path, agent, offset, size, mtime) VALUES (?, 'claude', 0, ?, ?)").run(bad, st.size, st.mtimeMs);
  itsLog(db, "claude:bad", bad);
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
  itsLog(db, "claude:moved", join(root, "moved-away.jsonl"));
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
  db.prepare("INSERT INTO sessions (key, agent, session_id, updated_at) VALUES ('claude:moving', 'claude', 'moving', ?)").run(T);
  itsLog(db, "claude:moving", file);
  sync();
  records.onTurn(mark("moving", "start", T));
  clock.t = T + 2 * MIN;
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
  clock.t = T + 62 * MIN;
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

test("Claude Code and Codex give the evidence from what they already keep: the session registry, and the thread's lock", async () => {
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
  let held: boolean | "unknown" = true;
  const turnOpen = () => assert.fail("whether a turn is open is asked of the records, not of messaging's reading of the rollout");
  const codexSays = (id = thread) => codexIntegration(db, { threadOpen: () => held, turnOpen }).turnEvidence!(id, T);
  assert.equal(codexSays(), "running");
  held = "unknown";
  assert.equal(codexSays(), "unknown");
  held = false;
  assert.equal(codexSays(), "gone");
  assert.equal(codexSays("not-a-thread"), "unknown");
});

/** Process evidence over a table the test writes: each running process's number and when it began (ms), or null where Windows won't say. */
function processes(table: Map<number, number | null>, now?: () => number) {
  return new ProcessEvidence({
    now,
    isAlive: (pid) => table.has(pid),
    lookUp: async (pids) =>
      new Map(
        pids.map((pid) => {
          const began = table.get(pid);
          return [pid, began ? { start: String((BigInt(began) + 11_644_473_600_000n) * 10_000n), path: null } : null];
        }),
      ),
  });
}

test("Grok's evidence is its registry's process: gone when that process is, and unknown wherever the registry alone would have to be believed", async () => {
  const home = join(root, "grok-evidence");
  mkdirSync(home, { recursive: true });
  const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const list = (...rows: object[]) => writeFileSync(join(home, "active_sessions.json"), JSON.stringify(rows));
  const row = (n: number, pid: number) => ({ session_id: id(n), pid, cwd: home, opened_at: iso(T) });
  const table = new Map<number, number | null>([
    [1, T - 5000],
    [2, T - 5000],
    [4, T + 60_000], // the number went to a later process
    [5, null], // Windows doesn't say
  ]);
  let now = T + MIN;
  let lastLine = T;
  const evidence = grokTurnEvidence(
    home,
    (session) => (session === id(2) ? undefined : { at: lastLine }),
    processes(table, () => now),
    () => now,
    () => now,
  );
  const says = (session: string, turnAt = T + 1000) => evidence(session, turnAt);
  assert.equal(await says(id(1)), "unknown", "no registry");
  list(row(1, 1), row(2, 2), row(3, 3), row(4, 4), row(5, 5), row(6, 1), row(6, 2), { ...row(7, 3), opened_at: "?" });
  const all = async (...ns: number[]) => Promise.all(ns.map((n) => says(id(n))));
  assert.deepEqual(await all(1, 2, 3, 4, 5), ["running", "running", "unknown", "unknown", "unknown"], "3 and 4 were gone when first looked at");
  assert.deepEqual(await all(6, 7, 8), ["unknown", "unknown", "unknown"], "listed twice, not understood, not listed");
  assert.equal(await says("not-a-session"), "unknown");
  // Its row goes while the process it named runs on: nothing is concluded. Then that process goes.
  list();
  assert.equal(await says(id(1)), "unknown");
  table.delete(1);
  assert.equal(await says(id(1)), "gone", "the next Grok tidied its row away, and its process is gone");
  assert.equal(await says(id(1), now), "gone", "as for any turn that began by when it was last seen");
  assert.equal(await says(id(1), now + 1), "unknown", "a turn that began later may be another process's");
  assert.equal(await says(id(1), T - 5001), "unknown", "and one from before it, an earlier one's");
  table.set(2, now); // seen before, and its number went to a later process since
  now += MIN;
  assert.equal(await says(id(2)), "gone");
  now += 10 * MIN;
  lastLine = now;
  assert.equal(await says(id(1)), "unknown", "its log goes on: it runs somewhere that lists nothing");
  lastLine = T;
  writeFileSync(join(home, "active_sessions.json"), "{");
  assert.deepEqual(await all(1, 2, 8), ["gone", "gone", "unknown"], "a registry that can't be read says nothing new");
});

test("the DeepSeek Harness's evidence is Agent Connector's plugin in it, where there is one, and the process it checked in with", async () => {
  const channel = new ClaudeChannel(join(root, "dsh-evidence"));
  mkdirSync(join(channel.dir, "sessions"), { recursive: true });
  const said = (id: string, v: object) => writeFileSync(join(channel.dir, "sessions", `${id}.json`), JSON.stringify(v));
  const table = new Map<number, number | null>([
    [1, T - 5000],
    [3, T + 60_000],
    [4, null],
    [5, T - 5000],
  ]);
  const at = new Map<string, number>();
  let now = T + 5000;
  const evidence = deepseekTurnEvidence(
    channel,
    (id) => ({ at: at.get(id) ?? T }),
    processes(table),
    () => now,
  );
  const says = (id: string, turnAt = T - 1000) => evidence(id, turnAt);
  said("here", { at: T, host: 1, client: "deepseek-harness" });
  said("died", { at: T, host: 2 });
  said("reused", { at: T, host: 3 });
  said("unclear", { at: T, host: 4 });
  said("older-plugin", { at: T });
  said("ended", { ended: T });
  said("elsewhere", { at: T, host: 5 });
  writeFileSync(join(channel.dir, "sessions", "broken.json"), "{");
  const all = async (...ids: string[]) => Promise.all(ids.map((id) => says(id)));
  assert.deepEqual(await all("here", "elsewhere"), ["running", "running"]);
  assert.deepEqual(await all("died", "reused", "ended"), Array(3).fill("unknown"), "never seen alive");
  assert.deepEqual(await all("unclear", "older-plugin", "broken", "no-plugin", "../here"), Array(5).fill("unknown"));
  // The process checked in once more after it was last looked at, and died: a turn that began by then began in it.
  said("elsewhere", { at: T + 9000, host: 5 });
  table.delete(5);
  assert.equal(await says("elsewhere", T + 8000), "gone");
  assert.equal(await says("elsewhere", T + 9001), "unknown");
  at.set("elsewhere", T + 5 * MIN); // its log goes on: it runs in a Harness without the plugin
  assert.equal(await says("elsewhere", T + 8000), "unknown");
  now = T + 5 * MIN;
  assert.equal(await says("here"), "unknown", "its process runs, and the plugin stopped speaking for the session");
  // The plugin says a session ended also when it is itself unloaded, so that alone closes no turn.
  said("here", { ended: T + 5 * MIN });
  assert.equal(await says("here"), "unknown", "the process it was last open in runs on");
  table.delete(1);
  assert.equal(await says("here"), "gone", "and now that process is gone");
});

test("a process that was gone when first looked at, or before the turn began, closes no turn: it may run where nothing lists it", async () => {
  const id = "aaaaaaaa-0000-4000-8000-0000000000de";
  const key = `grok:${id}`;
  const home = join(root, "grok-stale");
  mkdirSync(home, { recursive: true });
  const table = new Map<number, number | null>();
  const list = (pid: number, opened: number) =>
    writeFileSync(join(home, "active_sessions.json"), JSON.stringify([{ session_id: id, pid, cwd: home, opened_at: iso(opened) }]));
  const log = movable(id).find((l) => l.agent === grok)!;
  const live = wiredFor([grok], join(root, "grok-stale.db"), T);
  const says = grokTurnEvidence(
    home,
    () => ({ at: null }),
    processes(table),
    () => live.clock.t,
  );
  live.says.evidence = (session, turnAt) => (session === key ? says(id, turnAt) : "unknown");
  const passes = async (at: number) => {
    live.clock.t = at;
    for (let n = 0; n < 4; n++, live.clock.t += 20_000) await live.reconcile();
    return [lastTurn(live.db, key)?.startedAt, lastTurn(live.db, key)?.ended];
  };
  // A crash long ago left the row behind. An hour later the session runs on without a screen, and isn't listed.
  list(21, T);
  log.jsonl(log.home, [log.start(T + 60 * MIN, 1)]);
  live.clock.t = T + 60 * MIN + 2000;
  live.read();
  assert.deepEqual(await passes(T + 61 * MIN), [T + 60 * MIN, null]);
  log.jsonl(log.home, [log.end(T + 70 * MIN, 1)]);
  live.clock.t = T + 70 * MIN;
  live.read();
  assert.equal(lastTurn(live.db, key)?.ended, "finished", "its own log still says how it ended");
  // Now it runs in a listed process, which the engine sees; that one quits, and the next turn is again unlisted.
  table.set(22, T + 79 * MIN);
  list(22, T + 79 * MIN);
  log.jsonl(log.home, [log.start(T + 80 * MIN, 2)]);
  live.clock.t = T + 80 * MIN;
  live.read();
  assert.deepEqual(await passes(T + 81 * MIN), [T + 80 * MIN, null]);
  log.jsonl(log.home, [log.end(T + 83 * MIN, 2), log.start(T + 90 * MIN, 3)]);
  table.delete(22);
  live.clock.t = T + 90 * MIN;
  live.read();
  assert.deepEqual(await passes(T + 91 * MIN), [T + 90 * MIN, null], "the process that went is not the one this turn began in");
  live.db.close();
  rmSync(log.home);
});

test("an abort Codex writes for a turn after the next one began is that turn's: the next one is still open, and is cut off when Codex goes", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000004";
  const key = `codex:${id}`;
  const log = rollout(id);
  const live = wiredFor([codex], join(root, "late-abort.db"), T);
  let held = true;
  const says = codexIntegration(live.db, { threadOpen: () => held } as any).turnEvidence!;
  live.says.evidence = (session, turnAt) => (session === key ? says(id, turnAt) : "unknown");
  // (As Codex orders the keys: the root turn's id comes before the turn's own.)
  const abort = (at: number, turn: string) =>
    appendFileSync(
      log.file,
      `${JSON.stringify({ timestamp: iso(at), ordinal: 7, type: "event_msg", payload: { type: "turn_aborted", root_turn_id: "root", turn_id: turn, reason: "replaced" } })}\n`,
    );
  log.start(T + 1000, "a");
  log.start(T + 5000, "b");
  abort(T + 5200, "a");
  live.clock.t = T + 6000;
  live.read();
  for (let n = 0; n < 3; n++) {
    live.clock.t += 20_000;
    assert.deepEqual(await live.reconcile(), []);
  }
  held = false;
  await live.reconcile();
  live.clock.t += 20_000;
  await live.reconcile();
  assert.deepEqual(
    rows(live.db)
      .filter((r) => r.session === key)
      .map((r) => [r.turn_id, r.ended, r.ended_at]),
    [
      ["a", "unknown", T + 5000],
      ["b", "interrupted", live.clock.t],
    ],
  );
  live.db.close();
  rmSync(log.file);
});

/** The clock is set back while a turn runs, so its end carries an earlier time than its start. */
test("the clock set back during a turn: its end closes it all the same, in every agent's log, and in what fallback asks", async (context) => {
  stubSnapshots(context);
  context.mock.method(WorkspaceSnapshots.prototype, "skipReason", () => undefined); // (the logs name a folder that isn't there)
  const id = "0190cccc-0000-7ccc-8ddd-000000000021";
  const isOpen: Record<string, (file: string) => boolean | null> = { codex: codexTurnOpen, grok: grokTurnOpen, deepseek: deepseekTurnOpen };
  for (const l of movable(id)) {
    const key = `${l.agent.id}:${id}`;
    const cwd = join(root, `ws-set-back-${l.agent.id}`);
    mkdirSync(cwd, { recursive: true });
    const live = wiredFor([l.agent], join(root, `set-back-${l.agent.id}.db`), T);
    live.db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES (?, ?, ?, ?)").run(key, l.agent.id, id, cwd);
    const turns = () =>
      rows(live.db)
        .filter((r) => r.session === key)
        .map((r) => [r.started_at - T, r.ended, r.ended_at && r.ended_at - T, r.end_timed, r.changes]);
    l.jsonl(l.home, [...l.head, l.start(T + 60_000, 1)]);
    live.clock.t = T + 60_010;
    live.read();
    await live.tracker.settled();
    assert.equal(isOpen[l.agent.id]?.(l.home) ?? true, true, key);
    l.jsonl(l.home, [l.end(T + 59_000, 1)]); // a second's correction, two seconds in
    live.clock.t = T + 59_010;
    live.read();
    await live.tracker.settled();
    assert.equal(isOpen[l.agent.id]?.(l.home) ?? false, false, `${key}: nothing waits for a turn that is over`);
    // The end's own time can't be when it ended. The record gives the latest it can have been, and says so.
    assert.deepEqual(turns(), [[60_000, "finished", 60_000, 0, "none"]], key);
    // The row is main's: from the start to the time the log gives.
    assert.deepEqual(
      turnChangesOf(live.db, key).map((c) => [c.turnAt - T, c.endAt - T]),
      [[60_000, 59_000]],
      key,
    );
    // The next turn is one of its own, whatever its time.
    l.jsonl(l.home, [l.start(T + 59_500, 2)]);
    live.clock.t = T + 59_510;
    live.read();
    await live.tracker.settled();
    l.jsonl(l.home, [l.end(T + 65_000, 2)]);
    live.clock.t = T + 65_010;
    live.read();
    await live.tracker.settled();
    assert.deepEqual(turns().at(-1), [59_500, "finished", 65_000, 1, "recorded"], key);
    live.db.close();
    rmSync(l.home);
  }
});

test("Codex's turns are its own once it began one, also when the clock is set back to before the session began", () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000022";
  const [l] = movable(id);
  const copied = { timestamp: iso(T - 60 * MIN), type: "event_msg", payload: { type: "task_started", turn_id: "copied" } }; // of the thread it forked
  const got = marks(codex, [...l.head, copied, l.start(T + 1000, 1), l.end(T - 5000, 1), l.start(T - 4000, 2)], l.home);
  assert.deepEqual(
    got.map((m) => [m.phase, m.turn, m.at! - T]),
    [
      ["start", "t1", 1000],
      ["end", "t1", -5000],
      ["start", "t2", -4000],
    ],
  );
});

test("a turn that began and ended before its folder was first looked at wasn't measured, though it began after the engine did", async (context) => {
  let held: Promise<unknown> | undefined;
  stubSnapshots(context, () => held);
  const log = claudeLog("one-poll");
  const cwd = join(root, "ws-one-poll");
  mkdirSync(cwd, { recursive: true });
  const live = wired(join(root, "one-poll.db"), T);
  live.db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES ('claude:one-poll', 'claude', 'one-poll', ?)").run(cwd);
  log.prompt(T + 1000);
  log.duration(T + 1400);
  live.clock.t = T + 2000;
  live.read(); // both marks in one read: the two snapshots are of what the turn left
  await live.tracker.settled();
  // Read apart, but the first snapshot is done only after the turn's end was written: the same.
  let done!: () => void;
  held = new Promise<void>((ok) => (done = ok));
  log.prompt(T + 5000);
  live.clock.t = T + 5100;
  live.read();
  log.duration(T + 6000);
  live.clock.t = T + 9000;
  done();
  held = undefined;
  await new Promise((ok) => setImmediate(ok));
  live.clock.t = T + 9100;
  live.read();
  await live.tracker.settled();
  // And one that ran on after its first snapshot was measured.
  log.prompt(T + 20_000);
  live.clock.t = T + 20_100;
  live.read();
  await live.tracker.settled();
  log.duration(T + 25_000);
  live.clock.t = T + 25_100;
  live.read();
  await live.tracker.settled();
  assert.deepEqual(
    turnsBetween(live.db, "claude:one-poll", T, T + MIN).map((t) => [t.startedAt - T, t.ended, t.changes, t.changesId]),
    [
      [1000, "finished", "none", null],
      [5000, "finished", "none", null],
      [20_000, "finished", "recorded", 3],
    ],
  );
  assert.deepEqual(
    turnChangesOf(live.db, "claude:one-poll").map((c) => [c.turnAt - T, c.endAt - T]),
    [
      [1000, 1400],
      [5000, 6000],
      [20_000, 25_000],
    ],
    "the rows are main's",
  );
  live.db.close();
  rmSync(log.file);
});

test("the clock set back while the first snapshot is taken: the turn's end isn't taken for a later moment", async (context) => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES ('claude:s1', 'claude', 's1', ?)").run(root);
  const done: Array<() => void> = [];
  stubSnapshots(context, () => new Promise<void>((ok) => done.push(ok)));
  const clock = { t: T + 10_000, ticks: 0 };
  const engine = new Engine(db, []);
  const records = new TurnRecords(db, { since: T, now: () => clock.t, ticks: () => clock.ticks });
  const tracker = new TurnChanges(
    db,
    engine,
    join(root, "data"),
    T,
    () => clock.t,
    () => clock.ticks,
  );
  followTurns(engine, records, tracker);
  const give = (m: object) => {
    engine.emit("turn", m);
    engine.emit("turns", [m]);
  };
  give(mark("s1", "start", T + 10_000));
  // Two seconds pass, and the turn ends. Then the clock goes back five, and the snapshot is done.
  clock.ticks += 3000;
  clock.t += 3000 - 5000;
  done.shift()!();
  await new Promise((ok) => setImmediate(ok));
  give(mark("s1", "end", T + 12_000, "finished"));
  await new Promise((ok) => setImmediate(ok));
  done.shift()!();
  await tracker.settled();
  assert.deepEqual([lastTurn(db, "claude:s1")?.ended, lastTurn(db, "claude:s1")?.changes], ["finished", "none"]);
  assert.equal(turnChangesOf(db, "claude:s1").length, 1);
});

test("the clock set back while the end of a turn was half written, as its start was read: the turn wasn't measured", async (context) => {
  stubSnapshots(context);
  const log = claudeLog("half-end");
  const cwd = join(root, "ws-half-end");
  mkdirSync(cwd, { recursive: true });
  const live = wired(join(root, "half-end.db"), T);
  live.db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES ('claude:half-end', 'claude', 'half-end', ?)").run(cwd);
  log.prompt(T + 1000);
  const end = `${JSON.stringify({ sessionId: "half-end", type: "system", subtype: "turn_duration", timestamp: iso(T + 5000), durationMs: 1 })}\n`;
  appendFileSync(log.file, end.slice(0, 40));
  live.clock.t = T + 2000; // three seconds back
  live.read();
  await live.tracker.settled();
  appendFileSync(log.file, end.slice(40));
  live.clock.t = T + 5100;
  live.read();
  await live.tracker.settled();
  assert.deepEqual([lastTurn(live.db, "claude:half-end")?.ended, lastTurn(live.db, "claude:half-end")?.changes], ["finished", "none"]);
  live.db.close();
  rmSync(log.file);
});

test("an old Harness end read again leaves a newer turn with its number open, and two turns in one instant are two", () => {
  const live = wiredFor([deepseek], join(root, "again-number.db"), T);
  const dir = join(root, "dsh", "sessions", "ws", "again-number");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "session.v4.jsonl");
  const line = (type: "start" | "end", turn: number, at?: number) => ({
    type: `turn/${type}`,
    seq: 1,
    ...(at !== undefined && { time: T + at }),
    data: { turn, ...(type === "end" && { reason: { kind: "completed" } }) },
  });
  const read = (at: number, ...lines: object[]) => {
    appendFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
    live.clock.t = T + at;
    live.read();
  };
  const turns = () =>
    rows(live.db)
      .filter((r) => r.session === "deepseek:again-number")
      .map((r) => [r.turn_id, r.started_at - T, r.ended, r.ended_at && r.ended_at - T]);
  read(3000, { type: "session", version: 4, id: "again-number", cwd: "C:\\work", createdAt: T }, line("start", 1, 1000), line("end", 1));
  read(5000, line("start", 1, 4500));
  assert.deepEqual(turns(), [
    [1, 1000, "finished", 3000],
    [1, 4500, null, null],
  ]);
  read(6000, line("start", 1, 1000), line("end", 1)); // the first turn's own lines, again
  assert.deepEqual(turns().at(-1), [1, 4500, null, null], "the newer turn runs on");
  read(9000, line("end", 1, 8000));
  assert.deepEqual(turns().at(-1), [1, 4500, "finished", 8000]);
  // One ends and the next begins and ends, all in one millisecond.
  read(20_000, line("start", 2, 12_000), line("end", 2, 15_000), line("start", 3, 15_000), line("end", 3, 15_000));
  assert.deepEqual(turns().slice(-2), [
    [2, 12_000, "finished", 15_000],
    [3, 15_000, "finished", 15_000],
  ]);
  assert.equal(deepseekTurnOpen(file), false);
  live.db.close();
  rmSync(dir, { recursive: true });
});

test("a turn that only the next one's start ended takes its own end when the log gives it: once, and when it ended stays as it was", () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000023";
  const key = `codex:${id}`;
  const log = rollout(id);
  const live = wiredFor([codex], join(root, "own-end.db"), T);
  const abort = (at: number, turn: string, reason: string) =>
    appendFileSync(log.file, `${JSON.stringify({ timestamp: iso(at), type: "event_msg", payload: { type: "turn_aborted", turn_id: turn, reason } })}\n`);
  const turns = () =>
    rows(live.db)
      .filter((r) => r.session === key)
      .map((r) => [r.turn_id, r.ended, r.ended_at && r.ended_at - T, r.end_timed]);
  live.clock.t = T + MIN;
  log.start(T + 1000, "a");
  log.start(T + 5000, "b");
  abort(T + 5200, "a", "interrupted");
  live.read(); // all in one read
  assert.deepEqual(turns(), [
    ["a", "stopped", 5000, 0],
    ["b", null, null, 1],
  ]);
  log.start(T + 9000, "c");
  live.read();
  assert.deepEqual(turns()[1], ["b", "unknown", 9000, 1]);
  abort(T + 9100, "b", "replaced"); // in a later read, and it doesn't say how
  abort(T + 9200, "a", "replaced");
  live.read();
  assert.deepEqual(turns(), [
    ["a", "stopped", 5000, 0],
    ["b", "unknown", 9000, 0],
    ["c", null, null, 1],
  ]);
  // The same where the records couldn't be written at the time.
  live.db.exec("CREATE TRIGGER not_now BEFORE UPDATE ON turn_records BEGIN SELECT RAISE(ABORT, 'not now'); END");
  log.start(T + 12_000, "d");
  abort(T + 12_100, "c", "interrupted");
  live.read();
  live.db.exec("DROP TRIGGER not_now");
  log.start(T + 15_000, "e");
  live.read();
  assert.deepEqual(turns().slice(2), [
    ["c", "stopped", 12_000, 0],
    ["d", "unknown", 15_000, 1],
    ["e", null, null, 1],
  ]);
  live.db.close();
  rmSync(log.file);
});

test("a log read before there were records, and read again from where it was moved to, begins no turn", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000024";
  for (const l of movable(id)) {
    const key = `${l.agent.id}:${id}`;
    const ledger = join(root, `before-records-${l.agent.id}.db`);
    const before = openDb(ledger);
    const engine = new Engine(before, [l.agent]);
    l.jsonl(l.home, [...l.head, l.start(T + 1000, 1), l.end(T + 5000, 1), l.start(T + 9000, 2)]);
    engine.discover();
    engine.poll(); // as the version before this one read it
    before.exec("DELETE FROM session_files");
    noteFilesRead(before); // (the last step of migration 39)
    before.close();
    if ("text" in l) l.text = readFileSync(l.home);
    l.leave();
    const live = wiredFor([l.agent], ledger, T + 60 * MIN);
    live.clock.t = T + 60 * MIN + 1000;
    live.read();
    const turns = () =>
      rows(live.db)
        .filter((r) => r.session === key)
        .map((r) => [r.started_at - T, r.ended]);
    assert.deepEqual(turns(), [], key);
    l.back();
    l.jsonl(l.home, [l.end(T + 61 * MIN, 2), l.start(T + 62 * MIN, 3)]);
    live.clock.t = T + 63 * MIN;
    live.read();
    assert.deepEqual(turns(), [[62 * MIN, null]], `${key}: the turns from here on are recorded`);
    live.db.close();
    rmSync(l.home);
  }
});

/** A ledger as main's engine leaves it: it has read the file to its end, and has no turn records. The next openDb upgrades it. */
function readBefore(ledger: string, agent: typeof codex, file: string, updated: number) {
  const db = openDb(
    ledger,
    MIGRATIONS.filter((m) => m.version < 39),
  );
  let [session, cwd]: Array<string | undefined> = [];
  const state: Record<string, unknown> = {};
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  const sink = { session: (u: SessionUpdate) => ([session, cwd] = [u.sessionId, u.cwd ?? cwd]), event() {} };
  for (const text of lines) agent.parseLine(JSON.parse(text), { path: file, offset: 0, state }, sink);
  delete state.began; // (this version's own)
  const st = statSync(file);
  db.prepare("INSERT INTO files (path, agent, offset, size, mtime, state) VALUES (?, ?, ?, ?, ?, ?)").run(
    file,
    agent.id,
    st.size,
    st.size,
    st.mtimeMs,
    JSON.stringify(state),
  );
  db.prepare("INSERT INTO sessions (key, agent, session_id, file, cwd, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    `${agent.id}:${session}`,
    agent.id,
    session!,
    file,
    cwd ?? null,
    updated,
  );
  db.close();
}

test("an upgrade in the middle of a turn: its late end is no other turn's, which runs on, is measured, and is cut off when Codex goes", async (context) => {
  stubSnapshots(context);
  context.mock.method(WorkspaceSnapshots.prototype, "skipReason", () => undefined); // (the log names a folder that isn't there)
  const id = "0190cccc-0000-7ccc-8ddd-000000000041";
  const key = `codex:${id}`;
  const log = rollout(id);
  const ledger = join(root, "upgrade-mid-turn.db");
  log.start(T + 1000, "a");
  readBefore(ledger, codex, log.file, T + 1000);

  const live = wiredFor([codex], ledger, T + 2000);
  const says: { now: TurnEvidence } = { now: "running" };
  live.says.evidence = (session) => (session === key ? says.now : "unknown");
  const now = () =>
    rows(live.db)
      .filter((r) => r.session === key)
      .map((r) => [r.turn_id, r.ended, r.end_unsure, r.changes]);
  log.start(T + 5000, "b");
  live.clock.t = T + 5010;
  live.read();
  await live.tracker.settled();
  appendFileSync(
    log.file,
    `${JSON.stringify({ timestamp: iso(T + 5200), type: "event_msg", payload: { type: "turn_aborted", turn_id: "a", reason: "replaced" } })}\n`,
  );
  live.clock.t = T + 5210;
  live.read();
  await live.tracker.settled();
  assert.deepEqual(now(), [["b", null, 0, "pending"]], "a has no record, and b runs on");
  assert.deepEqual(turnChangesOf(live.db, key), [], "with its measurement");
  for (const found of ["running", "gone", "gone"] as const) {
    says.now = found;
    live.clock.t += 20_000;
    await live.reconcile();
  }
  await live.tracker.settled();
  assert.deepEqual(now(), [["b", "interrupted", 0, "recorded"]]);
  assert.deepEqual(
    turnChangesOf(live.db, key).map((c) => c.turnAt - T),
    [5000],
  );
  live.db.close();
  rmSync(log.file);
});

test("a line from before the upgrade that is written again begins no turn, and an unnamed end from then may be an earlier turn's", () => {
  const log = claudeLog("before-upgrade");
  const ledger = join(root, "before-upgrade.db");
  log.prompt(T + 1000);
  log.duration(T + 2000);
  readBefore(ledger, claude, log.file, T + 2000);
  const live = wired(ledger, T + 3000);
  const now = () =>
    rows(live.db)
      .filter((r) => r.session === "claude:before-upgrade")
      .map((r) => [r.started_at - T, r.ended]);
  live.clock.t = T + 60_000;
  log.prompt(T + 1000);
  live.read();
  assert.deepEqual(now(), []);
  log.prompt(T + 50_000);
  log.duration(T + 1500); // of a turn from before, or of this one with the clock set back
  live.read();
  assert.deepEqual(now(), [[50_000, null]]);
  log.prompt(T + 55_000);
  log.duration(T + 56_000);
  live.read();
  assert.deepEqual(now(), [
    [50_000, "unknown"],
    [55_000, "finished"],
  ]);
  live.db.close();
});

test("a turn's start written again after its end begins nothing, in every agent's log", () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000042";
  for (const l of movable(id)) {
    const key = `${l.agent.id}:${id}`;
    const live = wiredFor([l.agent], join(root, `start-again-${l.agent.id}.db`), T);
    l.jsonl(l.home, [...l.head, l.start(T + 1000, 1), l.end(T + 5000, 1), l.start(T + 1000, 1)]);
    live.clock.t = T + 6000;
    live.read();
    l.jsonl(l.home, [l.start(T + 1000, 1)]);
    live.read();
    assert.deepEqual(
      rows(live.db)
        .filter((r) => r.session === key)
        .map((r) => [r.started_at - T, r.ended]),
      [[1000, "finished"]],
      key,
    );
    live.db.close();
    rmSync(l.home);
  }
});

test("an end that may be another turn's never says how the open turn ended, and the open turn is never called interrupted", async (context) => {
  stubSnapshots(context);
  const live = wiredFor([], join(root, "whose-end.db"), T);
  const says = new Map<string, TurnEvidence>();
  live.says.evidence = (session) => says.get(session) ?? "unknown";
  const give = (id: string, phase: "start" | "end", at: number | undefined, more: object = {}) => {
    const m = { agent: "claude", sessionId: id, phase, ...(at !== undefined && { at: T + at }), ...(phase === "end" && { ended: "finished" }), ...more };
    live.engine.emit("turn", m);
    live.engine.emit("turns", [m]);
  };
  const turns = (id: string) =>
    rows(live.db)
      .filter((r) => r.session === `claude:${id}`)
      .map((r) => [r.started_at - T, r.ended, r.ended_at && r.ended_at - T, r.end_timed]);
  live.clock.t = T + 50_000;

  // A line that nobody could read stood before a prompt read again: it may have begun another turn.
  give("repeated", "start", 1000);
  live.db.exec("CREATE TRIGGER not_now BEFORE UPDATE ON turn_records BEGIN SELECT RAISE(ABORT, 'not now'); END");
  give("repeated", "start", 1000, { missed: true }); // and that couldn't be noted on the record just then
  live.db.exec("DROP TRIGGER not_now");
  give("repeated", "end", 9000);
  assert.deepEqual(turns("repeated"), [[1000, "unknown", 9000, 0]]); // it was over by then

  // The Harness gave a number again in a line that nobody could read: the end is of either turn.
  give("number", "start", 1000, { turn: 1 });
  give("number", "end", 9000, { turn: 1, missed: true });
  assert.deepEqual(turns("number"), [[1000, "unknown", 9000, 0]]);
  give("number", "start", 10_000, { turn: 2 });
  give("number", "start", 20_000, { turn: 3 });
  give("number", "end", 21_000, { turn: 2, missed: true }); // turn 2 is over, and how isn't known
  assert.deepEqual(turns("number").slice(1), [
    [10_000, "unknown", 20_000, 1],
    [20_000, null, null, 1],
  ]);

  // The end is dated before the open turn began. It is that turn's, with the clock set back; or it is that of a turn
  // before it, which only an unread line told of.
  give("before", "start", 10_000, { missed: true });
  give("before", "end", 9000);
  assert.deepEqual(turns("before"), [[10_000, null, null, 1]]);
  give("alone", "start", 10_000);
  give("alone", "end", 9000);
  assert.deepEqual(turns("alone"), [[10_000, "finished", 50_000, 0]], "with no other turn it can be of");

  // The open turn may be over by such an end. Its process goes: that doesn't say it was cut off.
  logged(live.db, "before", "cut-off");
  give("cut-off", "start", 10_000);
  for (const id of ["before", "cut-off"]) says.set(`claude:${id}`, "busy");
  await live.reconcile();
  for (const id of ["before", "cut-off"]) says.set(`claude:${id}`, "gone");
  for (let n = 0; n < 2; n++) {
    live.clock.t += 20_000;
    await live.reconcile();
  }
  assert.deepEqual(turns("before"), [[10_000, "unknown", 90_000, 0]]);
  assert.deepEqual(turns("cut-off"), [[10_000, "interrupted", 90_000, 0]]);
  await live.tracker.settled();
  live.db.close();
});

test("the measurers are told of every mark, also one no record can be made of, and a turn with no record still has its row, which none names", async (context) => {
  stubSnapshots(context);
  const live = wiredFor([], join(root, "every-mark.db"), T);
  live.db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES ('claude:s1', 'claude', 's1', ?)").run(root);
  const told: Array<[string, string]> = [];
  const { onTurn } = live.tracker;
  live.tracker.onTurn = (e, taken) => {
    told.push([e.phase, taken?.moves?.map((m) => (m.endedAt === null ? "began" : "ended")).join(" and ") ?? "undecided"]);
    return onTurn.call(live.tracker, e, taken);
  };
  const give = async (at: number, phase: "start" | "end", time?: number, turn?: string) => {
    live.clock.t = T + at;
    const m = { agent: "claude", sessionId: "s1", phase, ...(time !== undefined && { at: T + time }), ...(turn && { turn }) };
    live.engine.emit("turn", m);
    live.engine.emit("turns", [m]);
    await live.tracker.settled();
  };
  await give(1000, "start", 1000, "a");
  await give(1500, "start", 1000, "a"); // read again
  await give(3000, "start", undefined, "b"); // it says that a is over. b itself has no record: no time says when it began
  await give(5000, "end", 5000, "b");
  await give(7000, "start"); // no name and no time
  await give(8000, "end");
  await give(9000, "start", 9000, "c");
  await give(12_000, "end"); // whose it is, nothing says
  await give(13_000, "end", 13_000, "c");
  assert.deepEqual(told, [
    ["start", "began"],
    ["start", ""],
    ["start", "ended"],
    ["end", ""],
    ["start", "undecided"],
    ["end", "undecided"],
    ["start", "began"],
    ["end", "undecided"],
    ["end", "ended"],
  ]);
  assert.deepEqual(
    turnChangesOf(live.db, "claude:s1").map((c) => [c.turnAt - T, c.endAt - T]),
    [
      [1000, 3000],
      [3000, 5000], // b
      [7000, 8000],
      [9000, 12_000],
    ],
  );
  // No record names a row that isn't exactly its own turn's.
  assert.deepEqual(
    rows(live.db).map((r) => [r.turn_id, r.started_at - T, r.ended_at - T, r.changes, r.changes_id]),
    [
      ["a", 1000, 3000, "none", null],
      ["c", 9000, 13_000, "none", null],
    ],
  );
  live.db.close();
});

test("an engine that starts between two parts of a prompt measures the turn from there on, and its record names no row", async (context) => {
  stubSnapshots(context);
  const log = claudeLog("mid-prompt");
  const cwd = join(root, "ws-mid-prompt");
  mkdirSync(cwd, { recursive: true });
  const ledger = join(root, "mid-prompt.db");
  const first = wired(ledger, T);
  first.db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES ('claude:mid-prompt', 'claude', 'mid-prompt', ?)").run(cwd);
  log.prompt(T + 1000);
  first.clock.t = T + 1100;
  first.read();
  await first.tracker.settled();
  first.db.close();
  const live = wired(ledger, T + 1200);
  log.prompt(T + 1500);
  live.clock.t = T + 1600;
  live.read();
  await live.tracker.settled();
  log.duration(T + 9000);
  live.clock.t = T + 9100;
  live.read();
  await live.tracker.settled();
  assert.deepEqual(
    rows(live.db)
      .filter((r) => r.session === "claude:mid-prompt")
      .map((r) => [r.started_at - T, r.ended, r.ended_at - T, r.changes]),
    [[1000, "finished", 9000, "none"]],
  );
  assert.deepEqual(
    turnChangesOf(live.db, "claude:mid-prompt").map((c) => [c.turnAt - T, c.endAt - T]),
    [[1500, 9000]],
  );
  live.db.close();
  rmSync(log.file);
});

test("the clock set far back: a turn's start or end still ends the measurement before it, which would run on for good", async (context) => {
  stubSnapshots(context);
  const log = claudeLog("far-back");
  const cwd = join(root, "ws-far-back");
  mkdirSync(cwd, { recursive: true });
  const live = wired(join(root, "far-back.db"), T);
  live.db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES ('claude:far-back', 'claude', 'far-back', ?)").run(cwd);
  const read = async (at: number) => {
    live.clock.t = T + at;
    live.read();
    await live.tracker.settled();
  };
  log.prompt(T + 1000);
  await read(1100);
  log.duration(T - 60 * MIN); // the clock went back an hour
  await read(-60 * MIN + 100);
  live.clock.t = T + 20_000; // and is right again
  log.prompt(T + 20_000);
  await read(20_100);
  log.prompt(T - 50 * MIN); // back once more, and a turn begins with no end for the last
  await read(-50 * MIN + 100);
  assert.deepEqual(
    turnChangesOf(live.db, "claude:far-back").map((c) => [c.turnAt - T, c.endAt - T]),
    [
      [1000, -60 * MIN],
      [20_000, -50 * MIN],
    ],
  );
  assert.deepEqual(
    rows(live.db)
      .filter((r) => r.session === "claude:far-back")
      .map((r) => [r.started_at - T, r.ended, r.changes]),
    [
      [1000, "finished", "none"],
      [20_000, "unknown", "none"],
      [-50 * MIN, null, "none"],
    ],
  );
  live.db.close();
  rmSync(log.file);
});

test("what messaging asks of a log is answered as it always was, right or wrong: the turn records have a question of their own", () => {
  const kinds = { start: "task_started", end: "task_complete", abort: "turn_aborted" };
  let nth = 0;
  const write = (...events: Array<[keyof typeof kinds, number]>) => {
    const dir = join(root, `openly-${nth++}`);
    mkdirSync(dir, { recursive: true });
    const [rolloutFile, harness, updates] = ["rollout.jsonl", "session.v4.jsonl", "updates.jsonl"].map((name) => join(dir, name));
    const text = (line: (kind: keyof typeof kinds, turn: number, n: number) => object) =>
      events.map(([kind, turn], n) => `${JSON.stringify(line(kind, turn, n))}\n`).join("");
    writeFileSync(
      rolloutFile,
      text((kind, turn, n) => ({ timestamp: iso(T + n), type: "event_msg", payload: { type: kinds[kind], turn_id: `t${turn}` } })),
    );
    writeFileSync(
      harness,
      text((kind, turn, n) => ({ type: kind === "start" ? "turn/start" : "turn/end", seq: n, time: T + n, data: { turn } })),
    );
    writeFileSync(
      updates,
      text((kind) => ({ params: { update: { sessionUpdate: kind === "start" ? "user_message_chunk" : "turn_completed" } } })),
    );
    return [codexTurnOpen(rolloutFile), deepseekTurnOpen(harness), grokTurnOpen(updates)];
  };
  assert.deepEqual(write(["start", 1]), [true, true, true]);
  assert.deepEqual(write(["start", 1], ["end", 1]), [false, false, false]);
  assert.deepEqual(write(["start", 1], ["end", 1], ["start", 2]), [true, true, true]);
  // The last event decides, whichever turn it names.
  assert.deepEqual(write(["start", 1], ["start", 2], ["abort", 1]), [false, false, false]);
  assert.deepEqual(write(["start", 1], ["end", 1], ["start", 1]), [true, true, true]);
  // A Codex event looked at while half written isn't seen once it is whole.
  const half = join(root, "openly-0", "rollout.jsonl");
  const end = `${JSON.stringify({ timestamp: iso(T), type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } })}\n`;
  appendFileSync(half, end.slice(0, 60));
  assert.equal(codexTurnOpen(half), true);
  appendFileSync(half, end.slice(60));
  assert.equal(codexTurnOpen(half), true);
});

test("a process that went after the clock was set back says nothing of a turn, until it is seen running by the clock as it is now", async () => {
  const table = new Map<number, number | null>([11, 12].map((pid) => [pid, T - 120 * MIN]));
  const clock = { t: T };
  const seen = new SessionProcesses(
    processes(table, () => clock.t),
    () => clock.t,
  );
  const look = (pid: number, turnAt: number, open: boolean) => seen.look(`in ${pid}`, turnAt, open ? { pid, at: T - 119 * MIN, open: true } : undefined, null);
  for (const pid of [11, 12]) assert.equal(await look(pid, T - MIN, true), "running");
  // An hour back. One process goes, and its session runs on in one that nobody wrote down: its turn begins at a time
  // at which the first process was running, by the clock as it was then.
  clock.t = T - 60 * MIN;
  assert.equal(await look(12, T - MIN, true), "running", "the other is seen since");
  table.clear();
  clock.t = T - 50 * MIN;
  assert.equal(await look(11, T - 61 * MIN, false), "unknown");
  assert.equal(await look(12, T - 61 * MIN, false), "gone");
  assert.equal(await look(12, T - 55 * MIN, false), "unknown", "a turn that began after it was last seen");
});

/** A session's log, and a copy of it with more lines, in every format whose copy can stand beside it. */
const copied = (id: string) =>
  movable(id)
    .filter((l) => l.agent !== deepseek)
    .map((l) => ({
      ...l,
      copy(...lines: object[]) {
        mkdirSync(dirname(l.away), { recursive: true });
        writeFileSync(l.away, readFileSync(l.home));
        l.jsonl(l.away, lines);
      },
      gone() {
        for (const file of [l.home, l.away]) rmSync(file, { force: true });
      },
    }));

test("a turn isn't called interrupted while a file that may hold its end waits to be read: a new copy whose first read fails, or one that nobody has found yet", async (context) => {
  context.mock.method(console, "error", () => {});
  const id = "0190cccc-0000-7ccc-8ddd-000000000031";
  for (const l of copied(id)) {
    const key = `${l.agent.id}:${id}`;
    const ledger = join(root, `copy-fails-${l.agent.id}.db`);
    const first = wiredFor([l.agent], ledger, T, key);
    l.jsonl(l.home, [...l.head, l.start(T + 1000, 1)]);
    first.clock.t = T + 2000;
    first.read();
    first.db.close();
    // The engine starts again. The session went on in a copy of its log, and ended there. Its first read is undone.
    l.copy(l.end(T + 9000, 1));
    const live = wiredFor([l.agent], ledger, T + 10 * MIN, key);
    live.db.exec(`CREATE TRIGGER fails BEFORE UPDATE OF offset ON files WHEN NEW.path = '${l.away}' BEGIN SELECT RAISE(ABORT, 'not now'); END`);
    const passes = async () => {
      for (let n = 0; n < 4; n++) {
        live.clock.t += 20_000;
        live.read();
        assert.deepEqual(await live.reconcile(), [], key);
      }
    };
    await passes();
    assert.equal(lastTurn(live.db, key)?.ended, null, `${key}: a file wasn't read yet`);
    live.db.exec("DROP TRIGGER fails");
    live.read();
    const turn = () => [lastTurn(live.db, key)?.ended, lastTurn(live.db, key)?.endedAt, lastTurn(live.db, key)?.endTimed];
    assert.deepEqual(turn(), ["finished", T + 9000, true], key);
    l.gone();
    live.db.close();

    // And one that appears after the engine last looked for new files, with the process found gone once already.
    const late = wiredFor([l.agent], join(root, `copy-late-${l.agent.id}.db`), T, key);
    l.jsonl(l.home, [...l.head, l.start(T + 1000, 1)]);
    late.read();
    late.clock.t = T + MIN;
    assert.deepEqual(await late.reconcile(), []);
    l.copy(l.end(T + 9000, 1));
    late.clock.t += 20_000;
    assert.deepEqual(await late.reconcile(), [], key);
    late.read();
    assert.equal(lastTurn(late.db, key)?.ended, "finished", key);
    l.gone();
    late.db.close();
  }
});

test("a mark is known by itself alone: an end that stands in one of two copies counts, whatever the other holds and when", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000032";
  for (const l of copied(id)) {
    const key = `${l.agent.id}:${id}`;
    // Both have the turn's start. The log has a line of ten seconds in, and more after it. The copy has the end, at nine.
    for (const together of [true, false]) {
      const live = wiredFor([l.agent], join(root, `overlap-${l.agent.id}-${together}.db`), T, key);
      const turns = () =>
        rows(live.db)
          .filter((r) => r.session === key)
          .map((r) => [r.started_at - T, r.ended, r.ended_at && r.ended_at - T]);
      live.clock.t = T + 12_000;
      l.jsonl(l.home, [...l.head, l.start(T + 1000, 1)]);
      l.copy(l.end(T + 9000, 1));
      l.jsonl(l.home, [l.other(T + 10_000), l.other(T + 10_001), l.other(T + 10_002)]);
      if (!together) {
        renameSync(l.away, `${l.away}.later`);
        live.read();
        assert.deepEqual(turns(), [[1000, null, null]], key);
        renameSync(`${l.away}.later`, l.away);
      }
      live.read();
      assert.deepEqual(turns(), [[1000, "finished", 9000]], `${key}: the end that only the copy has`);
      // The same marks in the log too, one after the other, are the ones that were read.
      l.jsonl(l.home, [l.end(T + 9000, 1)]);
      live.read();
      assert.deepEqual(turns(), [[1000, "finished", 9000]], key);
      for (let n = 0; n < 3; n++, live.clock.t += 20_000) assert.deepEqual(await live.reconcile(), []);
      l.gone();
      live.db.close();
    }
  }
});

test("how long a process has been gone goes by a clock that nobody sets: set back or forward an hour in mid-turn, the turn is closed as soon", async () => {
  for (const by of [-60 * MIN, 60 * MIN])
    for (const seen of ["seen since", "not seen since"]) {
      const db = openDb(":memory:");
      const world = { t: T, ticks: 0 };
      const pass = (ms: number) => {
        world.t += ms;
        world.ticks += ms;
      };
      const table = new Map<number, number | null>([[11, T - 5000]]);
      const processSeen = new SessionProcesses(
        processes(table, () => world.ticks),
        () => world.t,
        () => world.ticks,
      );
      let wrote = T;
      const records = new TurnRecords(db, {
        since: T,
        now: () => world.t,
        ticks: () => world.ticks,
        evidence: (session, turnAt, readAt) => processSeen.look(session, turnAt, { pid: 11, at: T, open: true }, wrote, readAt),
      });
      logged(db, "s1");
      pass(1000);
      wrote = world.t;
      records.onTurn(mark("s1", "start", T + 1000));
      pass(5000);
      assert.deepEqual(await records.reconcile(), []);
      world.t += by; // the clock is set
      if (seen === "seen since") {
        pass(20_000);
        wrote = world.t;
        assert.deepEqual(await records.reconcile(), []);
      }
      table.delete(11);
      pass(20_000);
      assert.deepEqual(await records.reconcile(), [], "found gone once");
      pass(20_000);
      const [closed] = await records.reconcile();
      assert.deepEqual([closed?.ended, closed?.endedAt, closed?.endTimed], ["interrupted", Math.max(world.t, T + 1000), false], `${by}, ${seen}`);
      db.close();
    }
  // And a turn read just now isn't concluded about, however far the clock is set forward meanwhile.
  const db = openDb(":memory:");
  const world = { t: T, ticks: 0 };
  const records = new TurnRecords(db, { since: T, now: () => world.t, ticks: () => world.ticks, evidence: () => "gone" });
  logged(db, "s1");
  records.onTurn(mark("s1", "start", T));
  world.t += 60 * MIN;
  for (let n = 0; n < 3; n++, world.ticks += 2000) assert.deepEqual(await records.reconcile(), []);
  world.ticks = 10_000;
  await records.reconcile();
  assert.equal((await records.reconcile())[0]?.ended, "interrupted");
  db.close();
});

test("the log is right about a turn that was closed because its process was gone: its end, read later, is what the record says, and the measurers are told", async (context) => {
  stubSnapshots(context);
  const id = "0190cccc-0000-7ccc-8ddd-000000000033";
  for (const l of copied(id)) {
    const key = `${l.agent.id}:${id}`;
    const live = wiredFor([l.agent], join(root, `late-end-${l.agent.id}.db`), T, key);
    const told: Array<{ phase: string; said?: { record: number; ended: string } }> = [];
    const { onTurn } = live.tracker;
    live.tracker.onTurn = (e, taken) => {
      told.push({ phase: e.phase, ...(taken?.said && { said: taken.said }) });
      return onTurn.call(live.tracker, e, taken);
    };
    l.jsonl(l.home, [...l.head, l.start(T + 1000, 1)]);
    live.db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES (?, ?, ?, ?)").run(key, l.agent.id, id, root);
    live.clock.t = T + 2000;
    live.read();
    await live.tracker.settled();
    live.says.evidence = () => "busy";
    await live.reconcile();
    live.says.evidence = () => "gone";
    for (let n = 0; n < 2; n++) {
      live.clock.t += 20_000;
      await live.reconcile();
    }
    await live.tracker.settled();
    const before = lastTurn(live.db, key)!;
    assert.deepEqual([before.ended, before.endedAt, before.endTimed], ["interrupted", T + 42_000, false], key);
    // A copy of the log is found that holds its end, and one of the next turn.
    l.copy(l.end(T + 9000, 1), l.start(T + 50_000, 2));
    live.clock.t = T + 60_000;
    live.read();
    await live.tracker.settled();
    const after = turnsBetween(live.db, key, 0, Number.MAX_SAFE_INTEGER);
    assert.deepEqual({ ...before, ended: "finished" }, after[0], `${key}: only how it ended is another`);
    assert.deepEqual([after.length, after[1]?.startedAt, after[1]?.ended], [2, T + 50_000, null], key);
    assert.deepEqual(
      told.filter((x) => x.said).map((x) => [x.phase, x.said]),
      [["end", { record: before.id, ended: "finished" }]],
      key,
    );
    // That is final, and a record that its own log ended never changes.
    l.jsonl(l.away, [l.end(T + 9000, 1)]);
    live.read();
    assert.deepEqual(turnsBetween(live.db, key, 0, Number.MAX_SAFE_INTEGER)[0], after[0]);
    assert.throws(() => live.db.exec(`UPDATE turn_records SET ended = 'error' WHERE id = ${before.id}`));
    await live.tracker.settled();
    l.gone();
    live.db.close();
  }
});

test("a copy that turns up after the next turn began still says how the one before it ended, and nothing of the next", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000035";
  for (const l of copied(id))
    for (const holdsNext of [true, false]) {
      const key = `${l.agent.id}:${id}`;
      const live = wiredFor([l.agent], join(root, `before-last-${l.agent.id}-${holdsNext}.db`), T, key);
      const turns = () =>
        rows(live.db)
          .filter((r) => r.session === key)
          .map((r) => [r.started_at - T, r.ended, r.ended_at && r.ended_at - T]);
      const interrupt = async () => {
        for (let n = 0; n < 2; n++) {
          live.clock.t += 20_000;
          await live.reconcile();
        }
      };
      l.jsonl(l.home, [...l.head, l.start(T + 1000, 1)]);
      live.read();
      await interrupt();
      l.copy(l.end(T + 9000, 1), ...(holdsNext ? [l.start(T + 50_000, 2)] : []));
      renameSync(l.away, `${l.away}.later`);
      l.jsonl(l.home, [l.start(T + 50_000, 2)]);
      live.clock.t = T + 60_000;
      live.read();
      assert.deepEqual(turns(), [
        [1000, "interrupted", 40_000],
        [50_000, null, null],
      ]);
      renameSync(`${l.away}.later`, l.away);
      live.read();
      assert.deepEqual(
        turns(),
        [
          [1000, "finished", 40_000],
          [50_000, null, null],
        ],
        `${key}, ${holdsNext}`,
      );
      // The next one isn't in doubt by it.
      await interrupt();
      assert.deepEqual(turns()[1], [50_000, "interrupted", 100_000], `${key}, ${holdsNext}`);
      l.gone();
      live.db.close();
    }
});

test("a turn that only a late copy of the log holds, between two that are recorded, gets its record, placed by its own time, and the last turn stays the last", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000041";
  for (const l of copied(id))
    for (const [holds, lines, middle] of [
      ["both", [l.start(T + 20_000, 2), l.end(T + 25_000, 2), l.start(T + 50_000, 3)], ["finished", 25_000, 1]],
      ["not the last", [l.start(T + 20_000, 2), l.end(T + 25_000, 2)], ["finished", 25_000, 1]],
      ["no end of it", [l.start(T + 20_000, 2), l.start(T + 50_000, 3)], ["unknown", 50_000, 0]],
      ["no end of it, and not the last", [l.start(T + 20_000, 2)], ["unknown", 50_000, 0]],
    ] as const) {
      const key = `${l.agent.id}:${id}`;
      const which = `${key}, the copy holds ${holds}`;
      const ledger = join(root, `between-${l.agent.id}-${holds.replaceAll(/\W/g, "")}.db`);
      let live = wiredFor([l.agent], ledger, T, key);
      const turns = () =>
        (live.db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY started_at").all(key) as any[]).map((r) => [
          r.started_at - T,
          r.ended,
          r.ended_at && r.ended_at - T,
          r.end_timed,
        ]);
      const claims = () =>
        (
          live.db
            .prepare(
              "SELECT t.started_at AS at, c.claim FROM turn_record_claims c JOIN turn_records t ON t.id = c.turn WHERE t.session = ? ORDER BY t.started_at",
            )
            .all(key) as any[]
        ).map((c) => [c.at - T, c.claim]);
      l.jsonl(l.home, [...l.head, l.start(T + 1000, 1), l.end(T + 9000, 1)]);
      live.read();
      claimFor(live.db, "c-middle", key, T + 21_000);
      l.copy(...lines);
      renameSync(l.away, `${l.away}.later`);
      l.jsonl(l.home, [l.start(T + 50_000, 3)]);
      live.clock.t = T + 60_000;
      live.read();
      const [first, last] = [
        [1000, "finished", 9000, 1],
        [50_000, null, null, 1],
      ];
      assert.deepEqual(turns(), [first, last], which);
      renameSync(`${l.away}.later`, l.away);
      const said: unknown[] = [];
      const take = live.records.take.bind(live.records);
      live.records.take = (e) => {
        const taken = take(e);
        if (taken.said) said.push(taken.said);
        return taken;
      };
      live.read();
      const between = [20_000, ...middle];
      assert.deepEqual(turns(), [first, between, last], which);
      const record = (live.db.prepare("SELECT id FROM turn_records WHERE session = ? AND started_at = ?").get(key, T + 20_000) as any).id;
      assert.deepEqual(said, [{ record, ended: middle[0] }], `${which}: whoever assesses the session is told`);
      assert.deepEqual(claims(), [[20_000, "c-middle"]], which);
      assert.equal(lastTurn(live.db, key)?.startedAt, T + 50_000, which);
      assert.notEqual(readThrough(live.db, key), null, which);
      // Read again, by the same engine and by the next, it says nothing new.
      live.db.close();
      live = wiredFor([l.agent], ledger, T + 70_000, key);
      live.db.prepare("UPDATE files SET offset = 0, size = 0, state = '{}' WHERE path = ?").run(l.away);
      live.read();
      assert.deepEqual(turns(), [first, between, last], which);
      // And the last turn ends as its log says, and is followed as ever.
      l.jsonl(l.home, [l.end(T + 71_000, 3), l.start(T + 80_000, 4)]);
      live.clock.t = T + 81_000;
      live.read();
      assert.deepEqual(turns(), [first, between, [50_000, "finished", 71_000, 1], [80_000, null, null, 1]], which);
      live.db.close();
      l.gone();
    }
});

test("an end that was read without its start waits for it: a later copy with both gives the turn its record, wherever it stands", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000045";
  for (const l of copied(id))
    for (const next of [true, false])
      for (const parts of [false, true]) {
        const key = `${l.agent.id}:${id}`;
        const which = `${key}, next ${next}, in parts ${parts}`;
        const live = wiredFor([l.agent], join(root, `startless-${l.agent.id}-${next}-${parts}.db`), T, key);
        const third = next ? [l.start(T + 50_000, 3)] : [];
        l.jsonl(l.home, [...l.head, l.start(T + 1000, 1), l.end(T + 9000, 1), l.end(T + 25_000, 2), ...third]);
        live.clock.t = T + 60_000;
        live.read();
        claimFor(live.db, "c-middle", key, T + 21_000);
        assert.deepEqual(
          rows(live.db)
            .filter((r) => r.session === key)
            .map((r) => r.started_at - T),
          next ? [1000, 50_000] : [1000],
          which,
        );
        const lines = [...l.head, l.start(T + 1000, 1), l.end(T + 9000, 1), l.start(T + 20_000, 2), l.end(T + 25_000, 2), ...third];
        for (const part of parts ? lines.map((line) => [line]) : [lines]) {
          l.jsonl(l.away, part);
          live.read();
        }
        for (let n = 0; n < 2; n++) {
          live.clock.t += 20_000;
          await live.reconcile();
        }
        assert.deepEqual(
          (live.db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY started_at").all(key) as any[]).map((r) => [
            r.started_at - T,
            r.ended,
            r.ended_at - T,
            r.end_timed,
          ]),
          [[1000, "finished", 9000, 1], [20_000, "finished", 25_000, 1], ...(next ? [[50_000, "interrupted", 100_000, 0]] : [])],
          which,
        );
        assert.equal(lastTurn(live.db, key)?.startedAt, T + (next ? 50_000 : 20_000), which);
        assert.deepEqual(
          (
            live.db
              .prepare("SELECT t.started_at AS at FROM turn_record_claims c JOIN turn_records t ON t.id = c.turn WHERE t.session = ? AND t.started_at = ?")
              .all(key, T + 20_000) as any[]
          ).length,
          1,
          which,
        );
        live.db.close();
        l.gone();
      }
});

/** Every agent's log with a second one of the session's beside it, and Codex's from before it gave its turns ids. */
const besides = (id: string) => {
  const all = movable(id).map((l) => (l.agent === deepseek ? { ...l, away: join(root, "dsh", "sessions", "elsewhere", id, "session.v4.jsonl") } : l));
  const plain = (line: any) => ({ ...line, payload: { type: line.payload.type } });
  const codexes = all.filter((l) => l.agent === codex);
  const unnamed = codexes.map((l) => ({ ...l, start: (at: number, n: number) => plain(l.start(at, n)), end: (at: number, n: number) => plain(l.end(at, n)) }));
  return [
    ...all.map((l) => ({ l, names: l.agent === codex ? "ids" : l.agent === deepseek ? "numbers" : "none" })),
    ...unnamed.map((l) => ({ l, names: "none" })),
  ];
};

test("a turn isn't called interrupted where a copy has an end that may be its, with no start before it, or the start of another turn after it", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000048";
  type Log = ReturnType<typeof besides>[number]["l"];
  const cases: Array<{ what: string; copy: (l: Log) => object[]; ended: (names: string) => string; own?: true }> = [
    { what: "an end from after it began", copy: (l) => [l.end(T + 25_000, 2)], ended: (names) => (names === "ids" ? "finished" : "unknown") },
    { what: "an end from before it began", copy: (l) => [l.end(T + 9000, 2)], ended: (names) => (names === "ids" ? "finished" : "interrupted") },
    { what: "an end of another name", copy: (l) => [l.end(T + 25_000, 7)], ended: (names) => (names === "none" ? "unknown" : "interrupted") },
    { what: "another's start and end", copy: (l) => [l.start(T + 10_000, 1), l.end(T + 25_000, 1)], ended: () => "interrupted" },
    { what: "another's start from after it began", copy: (l) => [l.start(T + 30_000, 3)], ended: () => "unknown" },
    { what: "an end, and the turn has its own", copy: (l) => [l.end(T + 25_000, 2)], ended: () => "finished", own: true },
  ];
  for (const { l, names } of besides(id))
    for (const [n, { what, copy, ended, own }] of cases.entries())
      for (const when of ["while it runs", "once its process is gone"] as const) {
        const key = `${l.agent.id}:${id}`;
        const which = `${l.agent.name} (${names}): ${what}, read ${when}`;
        const live = wiredFor([l.agent], join(root, `lone-${l.agent.id}-${names}-${n}-${when.length}.db`), T, key);
        const read = (path: string, lines: object[]) => {
          l.jsonl(path, lines);
          live.read();
        };
        const gone = async () => {
          for (let pass = 0; pass < 2; pass++) {
            live.clock.t += 20_000;
            await live.reconcile();
          }
        };
        live.clock.t = T + 60_000;
        read(l.home, [...l.head, l.start(T + 20_000, 2), ...(own ? [l.end(T + 24_000, 2)] : [])]);
        const turn = () => rows(live.db).find((r) => r.session === key && r.started_at === T + 20_000)!;
        if (when === "while it runs") {
          read(l.away, [...l.head, ...copy(l)]);
          if (names !== "ids" && !own) assert.equal(turn().ended, null, `${which}: it isn't over for that`);
          await gone();
        } else {
          await gone();
          assert.equal(turn().ended, own ? "finished" : "interrupted", which);
          read(l.away, [...l.head, ...copy(l)]);
        }
        assert.equal(turn().ended, ended(names), which);
        // What is known of it by now stays: the next turn is one of its own, and cut off, if nothing speaks against it.
        read(l.home, [l.start(T + 200_000, 4)]);
        live.clock.t = T + 220_000;
        await gone();
        const all = rows(live.db).filter((r) => r.session === key && r.late === 0);
        assert.deepEqual(
          all.map((r) => [r.started_at - T, r.ended]),
          [
            [20_000, ended(names)],
            [200_000, "interrupted"],
          ],
          which,
        );
        live.db.close();
        for (const file of [l.home, l.away]) rmSync(file, { force: true });
      }
});

test("an end that stood by itself in one copy says nothing of the turn that runs once another copy says whose it is", async () => {
  const id = "lone-end-placed";
  const l = besides(id).find((x) => x.l.agent === claude)!.l;
  const key = `claude:${id}`;
  const third = l.home.replace("moved-from", "moved-third");
  const live = wiredFor([claude], join(root, "lone-end-placed.db"), T, key);
  l.jsonl(l.home, [l.start(T + 20_000, 2)]);
  live.clock.t = T + 60_000;
  live.read();
  l.jsonl(l.away, [l.end(T + 25_000, 1)]);
  live.read();
  l.jsonl(third, [l.start(T + 1000, 1), l.end(T + 25_000, 1)]);
  live.read();
  for (let pass = 0; pass < 2; pass++) {
    live.clock.t += 20_000;
    await live.reconcile();
  }
  assert.deepEqual(
    rows(live.db)
      .filter((r) => r.session === key)
      .map((r) => [r.started_at - T, r.ended]),
    [
      [20_000, "interrupted"],
      [1000, "finished"],
    ],
  );
  live.db.close();
  for (const file of [l.home, l.away, third]) rmSync(file, { force: true });
});

test("a late copy read in two passes says what it says in one: the older turn hit its limit, and the newer one finished", () => {
  const id = "limit-in-parts";
  const l = copied(id).find((x) => x.agent === claude)!;
  const limit = {
    sessionId: id,
    type: "assistant",
    timestamp: iso(T + 11_000),
    isApiErrorMessage: true,
    error: "rate_limit",
    message: { role: "assistant", content: [] },
  };
  for (const parts of [false, true]) {
    const live = wiredFor([claude], join(root, `limit-in-parts-${parts}.db`), T);
    // (Whoever holds a task meanwhile is told of a record that goes. This one is only put right.)
    live.db.exec("CREATE TRIGGER stays BEFORE DELETE ON turn_records BEGIN SELECT RAISE(ABORT, 'a record went'); END");
    l.jsonl(l.home, [l.start(T + 20_000, 2)]);
    live.clock.t = T + 21_000;
    live.read();
    l.jsonl(l.away, [l.start(T + 6000, 1), ...(parts ? [] : [limit])]);
    live.read();
    if (parts) l.jsonl(l.away, [limit]);
    live.read();
    l.jsonl(l.home, [l.end(T + 26_000, 2)]);
    live.read();
    assert.deepEqual(
      (live.db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY started_at").all(`claude:${id}`) as any[]).map((r) => [
        r.started_at - T,
        r.ended,
        r.ended_at - T,
        r.end_timed,
      ]),
      [
        [6000, "usage-limit", 11_000, 1],
        [20_000, "finished", 26_000, 1],
      ],
      `in parts: ${parts}`,
    );
    for (const change of ["ended = 'unknown'", "ended_at = ended_at + 1", "late = 0"])
      assert.throws(() => live.db.exec(`UPDATE turn_records SET ${change} WHERE late = 1`), /An ended turn never changes/, change);
    live.db.close();
    l.gone();
  }
});

test("a log that was written again is read again, though it isn't shorter: the end it holds now is the turn's, and nothing else is read twice", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000046";
  const text = (...lines: object[]) => Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  for (const l of movable(id))
    for (const how of ["at the same length", "at the same length and time", "longer"]) {
      const key = `${l.agent.id}:${id}`;
      const which = `${key}, ${how}`;
      const ledger = join(root, `again-${l.agent.id}-${how.replaceAll(" ", "-")}.db`);
      const before = [...l.head, l.start(T + 1000, 1), l.end(T + 5000, 1), l.start(T + 20_000, 2)];
      const end = l.end(T + 25_000, 2);
      const first = wiredFor([l.agent], ledger, T, key);
      first.clock.t = T + 21_000;
      // What stands after the start is as long as the end that will stand there.
      l.jsonl(l.home, before);
      appendFileSync(l.home, `${JSON.stringify({ x: "x".repeat(text(end).length - text({ x: "" }).length) })}\n`);
      const was = statSync(l.home);
      first.read();
      const stored = (db: any) => ["sessions", "events"].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all());
      const known = stored(first.db);
      const turns = (db: any) =>
        rows(db)
          .filter((r) => r.session === key)
          .map((r) => [r.started_at - T, r.ended, r.ended_at && r.ended_at - T]);
      assert.deepEqual(
        turns(first.db),
        [
          [1000, "finished", 5000],
          [20_000, null, null],
        ],
        which,
      );
      first.db.close();
      // The engine is off. The same log is written again, and now it holds the turn's end.
      writeFileSync(l.home, text(...before, end, ...(how === "longer" ? [l.other(T + 26_000)] : [])));
      const again = how.endsWith("time") ? was.mtime : new Date(was.mtimeMs + 60_000);
      utimesSync(l.home, again, again);
      if (how.startsWith("at")) assert.equal(statSync(l.home).size, was.size, which);
      const live = wiredFor([l.agent], ledger, T + 10 * MIN, key);
      for (let n = 0; n < 5; n++) {
        live.clock.t += 20_000;
        live.read();
        await live.reconcile();
      }
      assert.deepEqual(
        turns(live.db),
        [
          [1000, "finished", 5000],
          [20_000, "finished", 25_000],
        ],
        which,
      );
      assert.equal(readThrough(live.db, key) !== null, true, which);
      // The engine's own reading is as it was: a log that isn't shorter is read on from where it was.
      if (how.startsWith("at")) assert.deepEqual(stored(live.db), known, which);
      // And the session goes on as ever.
      l.jsonl(l.home, [l.start(T + 11 * MIN, 3), l.end(T + 12 * MIN, 3)]);
      live.clock.t = T + 13 * MIN;
      live.read();
      assert.deepEqual(turns(live.db).slice(2), [[11 * MIN, "finished", 12 * MIN]], which);
      live.db.close();
      rmSync(l.home, { force: true });
    }
});

test("a turn that only a late copy holds is never passed over in silence: while its record can't be written, the read is made again", async (context) => {
  context.mock.method(console, "error", () => {});
  const id = "0190cccc-0000-7ccc-8ddd-000000000042";
  const l = copied(id).find((x) => x.agent === codex)!;
  const key = `codex:${id}`;
  const live = wiredFor([codex], join(root, "between-unwritable.db"), T, key);
  const turns = () =>
    (live.db.prepare("SELECT started_at FROM turn_records WHERE session = ? ORDER BY started_at").all(key) as any[]).map((r) => r.started_at - T);
  l.jsonl(l.home, [...l.head, l.start(T + 1000, 1), l.end(T + 9000, 1)]);
  l.copy(l.start(T + 20_000, 2), l.end(T + 25_000, 2));
  renameSync(l.away, `${l.away}.later`);
  l.jsonl(l.home, [l.start(T + 50_000, 3)]);
  live.clock.t = T + 60_000;
  live.read();
  const through = readThrough(live.db, key);
  live.db.exec(`CREATE TRIGGER stop_late BEFORE INSERT ON turn_records WHEN NEW.started_at = ${T + 20_000} BEGIN SELECT RAISE(ABORT, 'stopped here'); END`);
  renameSync(`${l.away}.later`, l.away);
  live.clock.t = T + 70_000;
  live.read();
  assert.deepEqual(turns(), [1000, 50_000]);
  assert.ok((readThrough(live.db, key) ?? 0) <= through!, "what was read isn't said to be read");
  live.db.exec("DROP TRIGGER stop_late");
  live.read();
  assert.deepEqual(turns(), [1000, 20_000, 50_000]);
  live.db.close();
  l.gone();
});

test("what the log says while the files are looked through is read before anything is concluded: the turn ended, and the next one's claim isn't its", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000043";
  for (const l of movable(id)) {
    const key = `${l.agent.id}:${id}`;
    const live = wiredFor([l.agent], join(root, `grows-meanwhile-${l.agent.id}.db`), T, key);
    l.jsonl(l.home, [...l.head, l.start(T + 1000, 1)]);
    live.clock.t = T + 2000;
    live.read();
    // The log grows in the very step that looks for new files, before the turn is closed.
    const discover = live.engine.discover.bind(live.engine);
    let grown = false;
    live.engine.discover = () => {
      if (live.clock.t > T + 30_000 && !grown) {
        grown = true;
        l.jsonl(l.home, [l.end(T + 9000, 1), l.start(T + 20_000, 2)]);
        claimFor(live.db, "c-next", key, T + 21_000);
      }
      return discover();
    };
    for (let n = 0; n < 2; n++) {
      live.clock.t += 20_000;
      assert.deepEqual(await live.reconcile(), [], key);
    }
    assert.ok(grown, key);
    live.read();
    const claims = live.db.prepare("SELECT t.started_at AS at, c.claim FROM turn_record_claims c JOIN turn_records t ON t.id = c.turn").all() as any[];
    assert.deepEqual(
      turnsBetween(live.db, key, 0, Number.MAX_SAFE_INTEGER).map((t) => [t.startedAt - T, t.ended, t.endedAt && t.endedAt - T, t.endTimed]),
      [
        [1000, "finished", 9000, true],
        [20_000, null, null, true],
      ],
      key,
    );
    assert.deepEqual(claims, [], key);
    live.db.close();
    rmSync(l.home, { force: true });
  }
});

test("a turn that was closed as interrupted gives up the claims taken after its real end, once its log tells of that, or of the next turn's start", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000044";
  for (const l of copied(id))
    for (const says of ["its end", "the next start"]) {
      const key = `${l.agent.id}:${id}`;
      const live = wiredFor([l.agent], join(root, `gives-up-${l.agent.id}-${says.length}.db`), T, key);
      const claims = () =>
        (live.db.prepare("SELECT t.started_at AS at, c.claim FROM turn_record_claims c JOIN turn_records t ON t.id = c.turn ORDER BY 1, 2").all() as any[]).map(
          (c) => [c.at - T, c.claim],
        );
      l.jsonl(l.home, [...l.head, l.start(T + 1000, 1)]);
      live.clock.t = T + 2000;
      live.read();
      claimFor(live.db, "c-its", key, T + 5000);
      claimFor(live.db, "c-next", key, T + 21_000);
      for (let n = 0; n < 2; n++) {
        live.clock.t += 20_000;
        await live.reconcile();
      }
      assert.equal(lastTurn(live.db, key)?.ended, "interrupted", key);
      assert.deepEqual(
        claims(),
        [
          [1000, "c-its"],
          [1000, "c-next"],
        ],
        key,
      );
      live.db.exec("UPDATE work_claims SET state = 'released', ended_at = " + (T + 8000) + " WHERE id = 'c-its'");
      l.jsonl(l.home, [...(says === "its end" ? [l.end(T + 9000, 1)] : []), l.start(T + 20_000, 2), l.end(T + 30_000, 2)]);
      live.read();
      assert.deepEqual(
        claims(),
        [
          [1000, "c-its"],
          [20_000, "c-next"],
        ],
        `${key}: ${says}`,
      );
      live.db.close();
      l.gone();
    }
});

test("a fork's log whose first line was read by itself: its parent's turns are never taken for its own, nor after a restart", () => {
  const id = "session-forked-alone";
  const file = join(root, "dsh", "sessions", "ws", id, "session.v4.jsonl");
  const write = (...lines: object[]) => {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  };
  const turn = (phase: "start" | "end", seq: number, at: number, n: number) => ({
    type: `turn/${phase}`,
    seq,
    time: at,
    data: { turn: n, ...(phase === "end" && { reason: { kind: "completed" } }) },
  });
  for (const restarts of [false, true])
    for (const marker of ["before", "after"]) {
      const ledger = join(root, `fork-alone-${restarts}-${marker}.db`);
      let live = wiredFor([deepseek], ledger, T);
      const again = () => {
        if (restarts) {
          live.db.close();
          live = wiredFor([deepseek], ledger, T);
        }
        live.read();
      };
      const turns = () =>
        turnsBetween(live.db, `deepseek:${id}`, 0, Number.MAX_SAFE_INTEGER).map((t) => [t.startedAt - T, t.ended, t.endedAt && t.endedAt - T]);
      write({ type: "session", version: 4, id, cwd: "C:\\work", createdAt: T + 1000, isSeeded: true });
      again();
      write(turn("start", 1, T + 100, 1), turn("end", 2, T + 200, 1));
      again();
      // The line that ends what was taken over is dated as the parent's or as the fork's own.
      write({ type: "session/end-seed", seq: 3, time: marker === "before" ? T + 300 : T + 1000, data: { inherited: true } });
      again();
      assert.deepEqual(turns(), [], `restarts ${restarts}, marker ${marker}`);
      write(turn("start", 4, T + 2000, 2));
      again();
      write(turn("end", 5, T + 3000, 2));
      again();
      assert.deepEqual(turns(), [[2000, "finished", 3000]], `restarts ${restarts}, marker ${marker}`);
      live.db.close();
      rmSync(file);
    }
});

test("a turn called interrupted is unknown once a copy of its log turns up with a line that nobody can read, and what its log says once that is read", async () => {
  const id = "0190cccc-0000-7ccc-8ddd-000000000034";
  const key = `codex:${id}`;
  const l = copied(id).find((x) => x.agent === codex)!;
  const live = wiredFor([codex], join(root, "late-unreadable.db"), T, key);
  const turns = () =>
    rows(live.db)
      .filter((r) => r.session === key)
      .map((r) => [r.started_at - T, r.ended]);
  const interrupt = async () => {
    for (let n = 0; n < 2; n++) {
      live.clock.t += 20_000;
      await live.reconcile();
    }
  };
  l.jsonl(l.home, [...l.head, l.start(T + 1000, 1)]);
  live.read();
  await interrupt();
  assert.deepEqual(turns(), [[1000, "interrupted"]]);
  // Nothing in the line is long: there is only too much of it.
  l.copy({ ...l.end(T + 9000, 1), rows: Array(CHUNK / 2 + 10).fill(1) });
  live.read();
  assert.deepEqual(turns(), [[1000, "unknown"]]);
  l.jsonl(l.away, [l.end(T + 9000, 1)]);
  live.read();
  assert.deepEqual(turns(), [[1000, "finished"]]);
  // A later turn that was cut off is another matter: nothing that nobody could read stands after its start.
  l.jsonl(l.away, [l.start(live.clock.t, 2)]);
  live.read();
  await interrupt();
  live.read();
  assert.deepEqual(turns()[1]?.[1], "interrupted");
  l.gone();
  live.db.close();
});

test("every agent whose log the engine reads has evidence for its turns, and a Grok or Harness that dies mid-turn closes its turn", async () => {
  const db = openDb(":memory:");
  const channel = new ClaudeChannel(join(root, "dsh-dies"));
  const all = workbenchIntegrations(db, { claude: new ClaudeChannel(join(root, "claude-dies")), deepseek: channel });
  for (const agent of TRANSCRIPT_AGENTS) assert.equal(typeof all.get(agent.id)?.turnEvidence, "function", agent.name);

  // Through the engine and the recorder as main.ts wires them, on what each client leaves behind when it is killed.
  const table = new Map<number, number | null>([[11, T - 5000]]);
  const id = "aaaaaaaa-0000-4000-8000-0000000000dd";
  const home = join(root, "grok-dies");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "active_sessions.json"), JSON.stringify([{ session_id: id, pid: 11, cwd: home, opened_at: iso(T) }]));
  mkdirSync(join(channel.dir, "sessions"), { recursive: true });
  writeFileSync(join(channel.dir, "sessions", `${id}.json`), JSON.stringify({ at: T + 2000, host: 11 }));
  const fileOf = (key: string) => (db.prepare("SELECT file, updated_at AS at FROM sessions WHERE key = ?").get(key) ?? {}) as { file: string; at: number };
  const evidence: Record<string, (id: string, turnAt: number) => Promise<TurnEvidence>> = {
    grok: grokTurnEvidence(
      home,
      (s) => fileOf(`grok:${s}`),
      processes(table),
      () => T + 3000,
    ),
    deepseek: deepseekTurnEvidence(
      channel,
      (s) => fileOf(`deepseek:${s}`),
      processes(table),
      () => T + 3000,
    ),
  };
  const clock = { t: T };
  const engine = new Engine(db, [grok, deepseek]);
  const records = new TurnRecords(db, {
    since: T,
    now: () => clock.t,
    ticks: () => clock.t,
    evidence: (key, turnAt) => evidence[key.split(":")[0]](key.split(":")[1], turnAt),
  });
  engine.on("turn", (e: any) => records.onTurn(e));
  const logs = movable(id).filter((l) => l.agent === grok || l.agent === deepseek);
  for (const l of logs) l.jsonl(l.home, [...l.head, l.start(T + 1000, 1)]);
  engine.discover();
  engine.poll();
  const keys = logs.map((l) => `${l.agent.id}:${id}`);
  clock.t = T + MIN;
  for (let n = 0; n < 3; n++) assert.deepEqual(await records.reconcile(), []);
  for (const key of keys) assert.equal(lastTurn(db, key)?.ended, null, `${key}: its process runs`);
  table.delete(11);
  await records.reconcile();
  clock.t += 20_000;
  await records.reconcile();
  for (const key of keys) assert.deepEqual([lastTurn(db, key)?.ended, lastTurn(db, key)?.endedAt], ["interrupted", clock.t], key);
  db.close();
  for (const l of logs) rmSync(l.home);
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
  const { records, clock } = recorder(db, T);
  clock.t = T + MIN;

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
  first.clock.t = T + MIN;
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

test("what an undone read had seen is no other turn's: a turn read as history never takes the checkout for a live one's sake", async (context) => {
  context.mock.method(console, "error", () => {});
  const ws = checkout("co-undone", "ref: refs/heads/team/work", { "refs/heads/team/work": SHA1 });
  const live = wired(join(root, "undone-seen.db"), T, "claude:undone-b");
  for (const id of ["undone-a", "undone-b"])
    live.db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES (?, 'claude', ?, ?)").run(`claude:${id}`, id, ws);
  live.read(); // every other test's log
  const next = (live.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'turn_records'").get() as { seq: number }).seq + 1;
  // A live turn is recorded, and the read that recorded it is undone. The record's number goes to the next one read:
  // a turn that began before this engine did. Its process went, and nobody saw what it left behind.
  live.db.exec(
    "CREATE TRIGGER stop_offset BEFORE UPDATE OF offset ON files WHEN NEW.path LIKE '%undone-a.jsonl' BEGIN SELECT RAISE(ABORT, 'stopped here'); END",
  );
  claudeLog("undone-a").prompt(T + 1000);
  claudeLog("undone-b").prompt(T - 10 * MIN);
  live.read();
  assert.equal(lastTurn(live.db, "claude:undone-a"), null);
  assert.equal(lastTurn(live.db, "claude:undone-b")?.id, next);
  live.clock.t = T + 5 * MIN;
  for (let n = 0; n < 3; n++) await live.reconcile();
  assert.equal(lastTurn(live.db, "claude:undone-b")?.ended, null, "a new file wasn't read yet, and may be a copy of its log");
  live.db.exec("DROP TRIGGER stop_offset");
  live.read();
  await live.reconcile();
  await live.reconcile();
  const turn = lastTurn(live.db, "claude:undone-b");
  assert.deepEqual([turn?.ended, turn?.branch, turn?.commit], ["interrupted", null, null]);
  await live.tracker.settled();
  live.db.close();
});

// --- File changes --------------------------------------------------------------------------------------------------

/** The records and the file-change tracker on one ledger, wired as main.ts wires them, and given each mark as the engine gives it. */
function measured(name: string, cwd: string | null = join(root, name), since?: number) {
  if (cwd) {
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "a.ts"), "one\n");
  }
  const db = openDb(":memory:");
  db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES ('claude:s1', 'claude', 's1', ?)").run(cwd);
  logged(db, "s1");
  const says = new Map<string, TurnEvidence>();
  /** Time that passes for both, and that the computer's clock doesn't show. */
  const passed = { ms: 0 };
  const ticks = () => performance.now() + passed.ms;
  const records = new TurnRecords(db, { since, ticks, evidence: (session: string) => says.get(session) ?? "unknown" });
  const engine = new Engine(db, []);
  const tracker = new TurnChanges(db, engine, join(root, "data"), since, undefined, ticks);
  trackers.push(tracker);
  const reconcile = followTurns(engine, records, tracker);
  // As the engine gives a mark: inside its read of the log, and again once that read is stored.
  const both = (phase: "start" | "end", at: number, ended?: TurnMark["ended"], turn?: string) => {
    const m = mark("s1", phase, at, ended, turn);
    engine.emit("turn", m);
    engine.emit("turns", [m]);
  };
  return { db, records, tracker, both, reconcile, says, passed, file: cwd && join(cwd, "src", "a.ts") };
}

test("a measured turn: pending while it runs, then recorded with its file-change row, which has the record's own start time", async () => {
  const m = measured("ws-measured");
  const t = Date.now();
  m.both("start", t);
  assert.deepEqual([lastTurn(m.db, "claude:s1")?.changes, lastTurn(m.db, "claude:s1")?.changesId], ["pending", null]);
  await m.tracker.settled(); // the baseline is taken
  writeFileSync(m.file!, "one\ntwo\n");
  const end = Date.now() + 400; // git took its time for the baseline: the turn ran on after it
  m.both("end", end, "finished");
  // Ended, and its changes still being measured: a reader sees exactly that.
  assert.deepEqual(
    turnsBetween(m.db, "claude:s1", t, end).map((r) => [r.ended, r.changes]),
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
  // A row whose link couldn't be written, with the engine stopped before the record could say so. (The two are one
  // write, so a stop between them leaves neither.) The record says what it would have said: `none`.
  first
    .prepare(
      "INSERT INTO turn_records (session, started_at, ended_at, ended, closed_by, changes) VALUES ('claude:written', ?, ?, 'finished', 'log', 'pending')",
    )
    .run(T, T + 1);
  first.prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, files) VALUES ('claude:written', ?, ?, 'complete', '[]')").run(T - 5000, T - 4000); // an earlier turn's
  first.prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, files) VALUES ('claude:written', ?, ?, 'complete', '[]')").run(T, T + 1);
  first.close();

  const db = openDb(ledger);
  new TurnRecords(db, { since: T + 60 * MIN });
  assert.deepEqual(
    rows(db).map((r) => [r.session, r.changes, r.changes_id]),
    [
      ["claude:open", "none", null],
      ["claude:ended", "none", null],
      ["claude:kept", "recorded", 7],
      ["claude:written", "none", null],
    ],
  );
  // Nothing can write a row for them now: `recorded` is only ever given to a measurement under way.
  const [open, ended] = rows(db).map((r) => r.id);
  linkTurnChanges(db, open, T, T + 1, 99);
  linkTurnChanges(db, ended, T, T + 1, 99);
  markTurnChanges(db, ended, "pending");
  assert.deepEqual(
    rows(db).map((r) => r.changes),
    ["none", "none", "recorded", "none"],
  );
  db.close();
});

test("a turn's file-change row and its record's link to it are one write, and the row never waits on the record", async () => {
  const m = measured("ws-atomic");
  // The link can't be written. What stands in for the engine stopping between the two writes: both are undone.
  m.db.exec(
    "CREATE TRIGGER stop_between BEFORE UPDATE OF changes ON turn_records WHEN NEW.changes = 'recorded' BEGIN SELECT RAISE(ABORT, 'stopped here'); END",
  );
  const t = Date.now() + MIN; // (after the snapshots, however long they take)
  m.both("start", t);
  await m.tracker.settled();
  writeFileSync(m.file!, "one\ntwo\n");
  m.both("end", t + 300, "finished");
  await m.tracker.settled();
  // Then the row is written by itself, as it was before there were records, and the record names no row.
  assert.deepEqual(
    turnChangesOf(m.db, "claude:s1").map((c) => [c.turnAt, c.endAt, c.files.length]),
    [[t, t + 300, 1]],
  );
  assert.deepEqual(
    [lastTurn(m.db, "claude:s1")?.ended, lastTurn(m.db, "claude:s1")?.changes, lastTurn(m.db, "claude:s1")?.changesId],
    ["finished", "none", null],
  );

  // No note on a record can stop a measurement: with every write to the records refused, the rows are the same.
  const refused = measured("ws-refused");
  refused.db.exec("CREATE TRIGGER no_notes BEFORE UPDATE OF changes ON turn_records BEGIN SELECT RAISE(ABORT, 'no notes'); END");
  refused.both("start", t);
  refused.both("start", t + 500); // a prompt in parts
  await refused.tracker.settled();
  writeFileSync(refused.file!, "one\ntwo\n");
  refused.both("end", t + 300, "finished");
  await refused.tracker.settled();
  assert.deepEqual(
    turnChangesOf(refused.db, "claude:s1").map((c) => [c.turnAt, c.endAt, c.files.length]),
    [[t, t + 300, 1]],
  );
  assert.equal(lastTurn(refused.db, "claude:s1")?.changes, "none");
});

test("a measurement is its session's and its start's: an end that arrives late leaves the next turn's measurement alone", async () => {
  // Reconciliation closes one session's turn, then waits on another session's evidence. Meanwhile the first
  // session begins a new turn. Each closure is told at once, and by the start of the turn it ended.
  const db = openDb(":memory:");
  let other: TurnEvidence | Promise<TurnEvidence> = "busy";
  const clock = { t: T };
  const records = new TurnRecords(db, {
    since: T,
    now: () => clock.t,
    ticks: () => clock.t,
    evidence: (session: string) => (session === "claude:a" ? "gone" : other),
  });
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
  m.both("start", t - 5000);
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

test("turns begun in two folders and read at once: each is measured, and its checkout read, where it began", async (context) => {
  const at: string[] = [];
  stubSnapshots(context);
  context.mock.method(WorkspaceSnapshots.prototype, "snapshot", async (cwd: string) => `tree ${at.push(cwd)}`);
  const a = checkout("ws-moved-a", "ref: refs/heads/team/a", { "refs/heads/team/a": SHA1 });
  const b = checkout("ws-moved-b", "ref: refs/heads/team/b", { "refs/heads/team/b": SHA2 });
  const dir = join(root, "claude", "projects", "p");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "moved.jsonl");
  const line = (at: number, cwd: string, v: object) => JSON.stringify({ sessionId: "moved", timestamp: iso(T + at), cwd, ...v }) + "\n";
  const prompt = (at: number, cwd: string) => line(at, cwd, { type: "user", message: { role: "user", content: "go" } });
  const duration = (at: number, cwd: string) => line(at, cwd, { type: "system", subtype: "turn_duration", durationMs: 1 });
  const live = wired(join(root, "moved.db"), T);
  live.read(); // every other test's log
  await live.tracker.settled();
  at.length = 0;
  writeFileSync(file, prompt(1000, a) + duration(5000, a) + prompt(6000, b) + duration(9000, b) + prompt(10_000, a) + line(11_000, b, { type: "progress" }));
  live.clock.t = T + 12_000;
  live.read();
  await live.tracker.settled();
  assert.deepEqual([...at].sort(), [a, a, a, b, b], "a baseline and an end for each turn, in its own folder, and the open one's baseline");
  const turns = turnsBetween(live.db, "claude:moved", T, T + MIN);
  assert.deepEqual(
    turns.map((t) => [t.startedAt - T, t.branch, t.commit, t.changes]),
    [
      [1000, "team/a", SHA1, "none"], // over by the time its folder was looked at
      [6000, "team/b", SHA2, "none"],
      [10_000, "team/a", SHA1, "pending"], // the session went on to the other folder after it began
    ],
  );
  live.db.close();
  rmSync(file);
});

test("two turns a second apart whose process then dies are both settled: neither record waits for a measurement for good", async (context) => {
  stubSnapshots(context);
  const t = Date.now() - 20_000;
  const m = measured("ws-two-die", undefined, t); // the engine was there when they began
  m.both("start", t, undefined, "turn-1");
  m.both("start", t + 1000, undefined, "turn-2");
  await m.tracker.settled();
  m.says.set("claude:s1", "busy"); // seen in the turn after its first snapshot
  await m.reconcile();
  m.says.set("claude:s1", "gone");
  m.passed.ms += 20_000;
  await m.reconcile();
  await m.reconcile();
  await m.tracker.settled();
  const turns = rows(m.db).map((r) => [r.turn_id, r.started_at - t, r.ended, r.changes]);
  assert.deepEqual(turns, [
    ["turn-1", 0, "unknown", "none"], // over before its first snapshot was
    ["turn-2", 1000, "interrupted", "recorded"],
  ]);
  assert.deepEqual(
    turnChangesOf(m.db, "claude:s1").map((c) => [c.turnAt - t, c.endAt]),
    rows(m.db).map((r) => [r.started_at - t, r.ended_at]),
  );
});

test("each pass settles what a record still waits for: a note that couldn't be written, an end that wasn't told, a record that is gone", async (context) => {
  stubSnapshots(context);
  const t = Date.now();
  const states = (db: any) => rows(db).map((r) => r.changes);
  // The comparison fails, and that there will be no row can't be written on the record just then.
  const owed = measured("ws-owed");
  context.mock.method(WorkspaceSnapshots.prototype, "diff", async () => Promise.reject(new Error("no comparison")), { times: 1 });
  owed.both("start", t);
  owed.db.exec("CREATE TRIGGER no_notes BEFORE UPDATE OF changes ON turn_records BEGIN SELECT RAISE(ABORT, 'no notes'); END");
  owed.both("end", t + 3000, "finished");
  await owed.tracker.settled();
  await owed.reconcile();
  assert.deepEqual(states(owed.db), ["pending"]);
  owed.db.exec("DROP TRIGGER no_notes");
  await owed.reconcile();
  assert.deepEqual(states(owed.db), ["none"]);
  // The turn's end reached its record and not the tracker: the measurement ends where the record says.
  const untold = measured("ws-untold");
  untold.both("start", t);
  untold.records.onTurn(mark("s1", "end", t + 3000, "finished"));
  assert.deepEqual(states(untold.db), ["pending"]);
  await untold.reconcile();
  await untold.tracker.settled();
  assert.deepEqual(states(untold.db), ["recorded"]);
  assert.deepEqual(
    turnChangesOf(untold.db, "claude:s1").map((c) => [c.turnAt, c.endAt]),
    [[t, t + 3000]],
  );
  // An open turn's record is dropped with its age: so is its measurement. The next turn's is its own.
  const dropped = measured("ws-dropped");
  dropped.both("start", t);
  dropped.db.exec("DELETE FROM turn_records");
  await dropped.reconcile();
  dropped.both("start", t + 5000);
  dropped.both("end", t + 9000, "finished");
  await dropped.tracker.settled();
  assert.deepEqual(
    turnChangesOf(dropped.db, "claude:s1").map((c) => [c.turnAt, c.endAt]),
    [[t + 5000, t + 9000]],
  );
  // A turn still running is left alone.
  const running = measured("ws-running");
  running.both("start", t);
  await running.reconcile();
  assert.deepEqual(states(running.db), ["pending"]);
});

test("a turn closed because its process is gone has its file changes measured then", async () => {
  const t = Date.now() - 20_000; // live, and old enough for the runtime's evidence to count
  const m = measured("ws-gone", undefined, t); // the engine was there when it began
  m.both("start", t);
  await m.tracker.settled(); // the baseline is taken
  m.says.set("claude:s1", "busy");
  await m.reconcile();
  writeFileSync(m.file!, "one\nchanged before it died\n");
  m.says.set("claude:s1", "gone");
  m.passed.ms += 20_000;
  assert.deepEqual(await m.reconcile(), []);
  // Each closed turn is told to the file-change tracker as that turn's end.
  const closed = await m.reconcile();
  assert.equal(closed.length, 1);
  await m.tracker.settled();
  const turn = lastTurn(m.db, "claude:s1")!;
  assert.deepEqual([turn.ended, turn.changes], ["interrupted", "recorded"]);
  assert.equal((m.db.prepare("SELECT turn_at FROM turn_changes WHERE id = ?").get(turn.changesId) as any).turn_at, turn.startedAt);
});

test("a look at the logs answers for that instant alone: a time noted in the same millisecond, or later, says nothing for it", () => {
  const log = claudeLog("look");
  const live = wired(join(root, "look.db"), T);
  const ledger = () => JSON.stringify(live.db.prepare("SELECT * FROM session_files ORDER BY session, path").all());
  log.prompt(T + 1000);
  live.clock.t = T + 2000;
  live.read();
  assert.deepEqual([...live.records.readNow(["claude:look", "claude:never-seen"])], ["claude:look"], "a session with no known log isn't in it");
  const noted = ledger();
  // The log grows in the very millisecond it was read.
  log.duration(T + 2000);
  assert.equal(readThrough(live.db, "claude:look"), T + 2000);
  assert.deepEqual([...live.records.readNow(["claude:look"])], []);
  assert.equal(ledger(), noted, "a look writes nothing");
  live.read();
  assert.deepEqual([...live.records.readNow(["claude:look"])], ["claude:look"]);
  // A mark still waiting for its record: the records don't say all the log said.
  live.db.prepare("INSERT INTO turn_marks (session, phase, at, read_at, waiting) VALUES ('claude:look', 'start', ?1, ?1, 1)").run(T + 3000);
  assert.deepEqual([...live.records.readNow(["claude:look"])], []);
  live.db.prepare("DELETE FROM turn_marks WHERE waiting = 1").run();
  // A line the engine went past without reading: what it said is in no record, however far the log is read.
  const state = (live.db.prepare("SELECT state FROM files WHERE path = ?").get(log.file) as { state: string }).state;
  live.db
    .prepare("UPDATE files SET state = ? WHERE path = ?")
    .run(JSON.stringify({ ...JSON.parse(state), "engine:turns": { passed: { after: null } } }), log.file);
  assert.deepEqual([...live.records.readNow(["claude:look"])], []);
  live.db.prepare("UPDATE files SET state = ? WHERE path = ?").run(state, log.file);
  assert.deepEqual([...live.records.readNow(["claude:look"])], ["claude:look"]);
  rmSync(log.file);
  assert.deepEqual([...live.records.readNow(["claude:look"])], [], "a log that is gone");
  live.db.close();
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
  assert.equal(tidyTurns(db, now), 0);
  assert.equal(lastTurn(db, "claude:s1")?.ended, null, "still there for its end to find");
  recorder(db, now).records.onTurn(mark("s1", "end", now - 29 * day, "finished"));
  const turn = lastTurn(db, "claude:s1");
  assert.deepEqual([turn?.startedAt, turn?.endedAt, turn?.ended], [now - 31 * day, now - 29 * day, "finished"]);
  assert.equal(tidyTurns(db, now), 0, "ended inside the 30 days: kept");
  assert.equal(tidyTurns(db, now + 2 * day), 1, "and gone 30 days after its end");
  db.close();
});

test("a start that waits to be recorded is kept past the 30 days until its end is read, and marks that go aren't taken for new ones", () => {
  const day = 24 * 60 * MIN;
  const log = claudeLog("waits-long");
  const ledger = join(root, "waits-long.db");
  const now = () =>
    rows(live.db)
      .filter((r) => r.session === "claude:waits-long")
      .map((r) => [r.started_at - T, r.ended_at && r.ended_at - T, r.ended]);
  let live = wired(ledger, T);
  live.db.exec("CREATE TRIGGER no_record BEFORE INSERT ON turn_records BEGIN SELECT RAISE(ABORT, 'not now'); END");
  log.prompt(T + 1000);
  live.read();
  assert.deepEqual(now(), [], "its record can't be written: the mark waits");
  live.db.exec("DROP TRIGGER no_record");
  live.db.close(); // the engine stops, and the turn ends while it is down

  log.duration(T + 2 * day);
  live = wired(ledger, T + 31 * day);
  tidyTurns(live.db, T + 31 * day); // (main.ts does this after the first reading)
  live.read();
  tidyTurns(live.db, T + 31 * day);
  assert.deepEqual(now(), [[1000, 2 * day, "finished"]]);

  // Thirty days after its end it goes, with its marks. Its lines written again, or copied, are still the past.
  live.clock.t = T + 33 * day;
  assert.equal(tidyTurns(live.db, live.clock.t), 1);
  assert.equal((live.db.prepare("SELECT COUNT(*) AS n FROM turn_marks WHERE session = 'claude:waits-long'").get() as any).n, 0);
  log.prompt(T + 1000);
  live.read();
  assert.deepEqual(now(), []);
  log.prompt(T + 33 * day);
  live.read();
  assert.deepEqual(now(), [[33 * day, null, null]]);
  live.db.close();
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

  assert.deepEqual([tidyLedger(db, now).removed, tidyTurns(db, now)], [1, 1]);
  assert.deepEqual(
    rows(db).map((r) => r.session),
    ["claude:old-open", "claude:edge", "claude:new", "claude:new-open"],
  );
  assert.equal(tidyTurns(db, now), 0);

  // Reading months of old logs for the first time: a turn counts by its end, as the upkeep above counts it.
  const { records, clock, says } = recorder(db, now);
  records.onTurn(mark("ancient", "start", now - 31 * day));
  records.onTurn(mark("ancient", "end", now - 31 * day + 1000, "finished"));
  assert.equal(lastTurn(db, "claude:ancient"), null, "ended outside the 30 days: no record");
  records.onTurn(mark("long", "start", now - 31 * day));
  records.onTurn(mark("long", "end", now - 29 * day, "finished"));
  const long = lastTurn(db, "claude:long");
  assert.deepEqual([long?.startedAt, long?.endedAt, long?.ended], [now - 31 * day, now - 29 * day, "finished"], "began outside, ended inside: kept");
  assert.equal(tidyTurns(db, now), 0, "and the upkeep agrees");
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
  assert.equal(tidyTurns(db, now), 0);
  assert.deepEqual(await records.reconcile(), []);
  assert.equal(lastTurn(db, "claude:dangling")?.ended, null, "one look is not enough");
  assert.deepEqual(await records.reconcile(), [], "dropped, not closed: no ending is claimed for it");
  assert.equal(lastTurn(db, "claude:dangling"), null);
  assert.equal(lastTurn(db, "claude:alive")?.ended, null, "a session still working keeps its turn, however old");
  assert.equal(lastTurn(db, "claude:old-open")?.ended, null, "and one whose log isn't known to be read stays");
  // A turn past its keeping whose log is gone altogether has nothing left to wait for.
  db.prepare("INSERT INTO files (path, agent, offset, size, mtime) VALUES (?, 'claude', 9, 9, 1)").run(join(root, "deleted.jsonl"));
  itsLog(db, "claude:alive", join(root, "deleted.jsonl"));
  says.set("claude:alive", "gone");
  await records.reconcile();
  await records.reconcile();
  assert.equal(lastTurn(db, "claude:alive"), null);
});
