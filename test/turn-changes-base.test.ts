// File-change records are measured exactly as they were before turn records existed. The same turn marks are given
// to a tracker on its own, wired as main.ts wired it on the base branch, and to a tracker with the turn records
// beside it, wired as main.ts wires them now (followTurns). The `turn_changes` rows must be the same, row for row:
// for each agent's log, with times, without them, and mixed. Temporary ledgers and folders only. No agent is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-turns-base-"));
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

const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { claude } = await import("../src/agents/claude.ts");
const { codex } = await import("../src/agents/codex.ts");
const { grok } = await import("../src/agents/grok.ts");
const { deepseek } = await import("../src/agents/deepseek.ts");
const { TurnChanges } = await import("../src/turn-changes.ts");
const { WorkspaceSnapshots } = await import("../src/workspace-snapshots.ts");
const { TurnRecords, followTurns } = await import("../src/turn-records.ts");
type TurnEvent = import("../src/engine.ts").TurnEvent;

const SINCE = Date.UTC(2026, 11, 20, 12);
const iso = (ms: number) => new Date(SINCE + ms).toISOString();

/** Every turn mark an agent's reader gives for these log lines, as the engine hands them on. */
function marksOf(agent: any, lines: any[], path: string): TurnEvent[] {
  const out: TurnEvent[] = [];
  const sink = new Proxy({ turn: (m: any) => out.push({ agent: agent.id, ...m }) } as any, { get: (target, key) => target[key] ?? (() => {}) });
  const state = {};
  for (const [n, v] of lines.entries()) agent.parseLine(v, { path, offset: n, state }, sink);
  return out;
}

// --- Each agent's log, in its own format ---------------------------------------------------------------------------

const claudeLines = () => {
  const line = (ms: number, v: object) => ({ sessionId: "c1", timestamp: iso(ms), ...v });
  const prompt = (ms: number, extra: object = {}) => line(ms, { type: "user", message: { role: "user", content: "go" }, ...extra });
  const duration = (ms: number) => line(ms, { type: "system", subtype: "turn_duration", durationMs: 1 });
  return [
    prompt(1000),
    prompt(1500), // the same prompt, in parts
    duration(9000),
    prompt(20_000),
    line(26_000, { type: "user", interruptedMessageId: "m1", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
    prompt(40_000),
    line(45_000, {
      type: "assistant",
      isApiErrorMessage: true,
      error: "rate_limit",
      message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "x" }], usage: { input_tokens: 0, output_tokens: 0 } },
    }),
    duration(45_100), // the duration Claude Code writes after its failure notice
    line(60_000, { type: "user", isMeta: true, origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification/>" } }),
    prompt(70_000), // a new prompt with the last turn never ended
    duration(80_000),
  ];
};
const codexLines = () => {
  const event = (ms: number, payload: object) => ({ timestamp: iso(ms), type: "event_msg", payload });
  return [
    { timestamp: iso(0), type: "session_meta", payload: { id: "x1", timestamp: iso(0), cwd: "C:\\work" } },
    event(1000, { type: "task_started", turn_id: "t1" }),
    event(5000, { type: "task_complete", turn_id: "t1" }),
    event(10_000, { type: "task_started", turn_id: "t2" }),
    event(11_000, { type: "task_started", turn_id: "t3" }), // a second task a second later, the first not ended
    event(11_500, { type: "turn_aborted", turn_id: "t2", reason: "interrupted" }), // the first one's end, written late
    event(20_000, { type: "task_complete", turn_id: "t3", error: { codex_error_info: "other", message: "x" } }),
    event(30_000, { type: "task_started", turn_id: "t4" }),
    event(30_000, { type: "task_started", turn_id: "t5" }), // two ids in one millisecond
    event(36_000, { type: "task_complete", turn_id: "t5" }),
  ];
};
const grokLines = () => {
  const update = (ms: number, sessionUpdate: string, extra: object = {}) => ({
    method: sessionUpdate === "turn_completed" ? "_x.ai/session/update" : "session/update",
    params: { sessionId: "g1", update: { sessionUpdate, ...extra }, _meta: { agentTimestampMs: SINCE + ms } },
  });
  const said = (ms: number) => update(ms, "user_message_chunk", { content: { type: "text", text: "x" } });
  return [
    said(1000),
    said(1000), // a prompt arrives in chunks
    update(8000, "turn_completed", { prompt_id: "p1", stop_reason: "end_turn" }),
    said(20_000),
    update(22_000, "turn_completed", { prompt_id: "p2", stop_reason: "cancelled" }),
    said(30_000),
    said(40_000), // no end for the turn before
    update(48_000, "turn_completed", { prompt_id: "p4", stop_reason: "end_turn" }),
  ];
};
const deepseekLines = () => [
  { type: "session", version: 4, id: "d1", cwd: "C:\\work", createdAt: SINCE },
  { type: "turn/start", seq: 1, time: SINCE + 1000, data: { turn: 1 } },
  { type: "turn/end", seq: 2, time: SINCE + 5000, data: { turn: 1, reason: { kind: "completed" } } },
  { type: "turn/start", seq: 3, time: SINCE + 9000, data: { turn: 2 } },
  { type: "turn/start", seq: 4, time: SINCE + 9500, data: { turn: 2 } },
  { type: "turn/end", seq: 5, time: SINCE + 30_000, data: { turn: 2, reason: { kind: "completed" } } },
  { type: "turn/end", seq: 6, time: SINCE + 30_000, data: { turn: 2, reason: { kind: "completed" } } }, // read twice
];
const LOGS: Array<[string, () => TurnEvent[]]> = [
  ["Claude Code", () => marksOf(claude, claudeLines(), join(root, "claude", "projects", "p", "c1.jsonl"))],
  ["Codex", () => marksOf(codex, codexLines(), join(root, "codex", "sessions", "rollout-x1.jsonl"))],
  ["Grok", () => marksOf(grok, grokLines(), join(root, "grok", "sessions", "ws", "g1", "updates.jsonl"))],
  ["DeepSeek Harness", () => marksOf(deepseek, deepseekLines(), join(root, "dsh", "sessions", "ws", "d1", "session.v4.jsonl"))],
];

// --- The same marks, read in different ways ------------------------------------------------------------------------

/** A mark as it is given, and when it is read: a mark with no time of its own takes that one. */
type Read = { mark: TurnEvent; read: number };
const READ_LAG = 30;
const timed = (marks: TurnEvent[], shift = 0): Read[] => marks.map((mark) => ({ mark, read: mark.at! + READ_LAG + shift }));
const without = (reads: Read[], which: (r: Read, n: number) => boolean): Read[] =>
  reads.map((r, n) => (which(r, n) ? { mark: { ...r.mark, at: undefined }, read: r.read } : r));
const WAYS: Array<[string, (marks: TurnEvent[]) => Read[]]> = [
  ["as logged", (m) => timed(m)],
  ["with no times", (m) => without(timed(m), () => true)],
  ["starts without a time", (m) => without(timed(m), (r) => r.mark.phase === "start")],
  ["ends without a time", (m) => without(timed(m), (r) => r.mark.phase === "end")],
  ["every other mark without a time", (m) => without(timed(m), (_, n) => n % 2 === 0)],
  ["read twice", (m) => [...timed(m), ...timed(m, 100_000)]],
  ["read twice, the second time with no times", (m) => [...timed(m), ...without(timed(m, 100_000), () => true)]],
  ["dated an hour before the engine started", (m) => timed(m).map((r) => ({ mark: { ...r.mark, at: r.mark.at! - 3_600_000 }, read: r.read }))],
];

/**
 * The spans a tracker on the base branch measures for these marks: its rules, written out again from that branch's
 * src/turn-changes.ts, so the tracker itself can't drift from them unnoticed.
 */
function baseSpans(reads: Read[]): Array<[string, number, number]> {
  const open = new Map<string, number>();
  const out: Array<[string, number, number]> = [];
  for (const { mark, read } of reads) {
    const at = mark.at ?? read;
    if (at < SINCE - 30_000) continue; // reading history
    const key = `${mark.agent}:${mark.sessionId}`;
    if (mark.phase === "start") {
      const prev = open.get(key);
      if (prev !== undefined) {
        if (at - prev < 2000) continue; // the same turn's prompt in several parts
        out.push([key, prev, at]); // a new turn with no end mark for the last: the last ended here
      }
      open.set(key, at);
    } else if (open.has(key)) {
      out.push([key, open.get(key)!, at]);
      open.delete(key);
    }
  }
  return out;
}

const SESSIONS = ["claude:c1", "codex:x1", "grok:g1", "deepseek:d1"];
let made = 0;
/** A ledger with the four sessions, each in a folder of its own, and a tracker over it on a clock the test moves. */
function side(clock: { t: number }, wire: (engine: any, db: any, tracker: any) => void) {
  const n = made++;
  const db = openDb(":memory:");
  for (const key of SESSIONS) {
    const cwd = join(root, `ws-${n}`, key.replace(":", "-"));
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "a.txt"), "one\n");
    db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES (?, ?, ?, ?)").run(key, key.split(":")[0], key.split(":")[1], cwd);
  }
  const engine = new Engine(db, []);
  const tracker = new TurnChanges(db, engine, join(root, `data-${n}`), SINCE, () => clock.t);
  trackers.push(tracker);
  wire(engine, db, tracker);
  const stored = () => db.prepare("SELECT session, turn_at, end_at, status, note, files FROM turn_changes ORDER BY id").all() as any[];
  const cwd = (key: string) => (db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(key) as any).cwd as string;
  return { db, engine, tracker, stored, cwd };
}
/** The base branch's main.ts, word for word: every mark to the tracker. */
const alone = (clock: { t: number }) => side(clock, (engine, _db, tracker) => engine.on("turn", (e: TurnEvent) => tracker.onTurn(e)));
/** main.ts now: the turn records beside the tracker. */
const withRecords = (clock: { t: number }) =>
  side(clock, (engine, db, tracker) => followTurns(engine, new TurnRecords(db, { since: SINCE, now: () => clock.t }), tracker));

/** Gives both sides each mark at the same moment, lets what it started finish, and returns both sides' rows. */
async function feed(reads: Read[], change?: (cwd: string, n: number) => void) {
  const clock = { t: SINCE };
  const base = alone(clock);
  const mine = withRecords(clock);
  for (const [n, { mark, read }] of reads.entries()) {
    clock.t = Math.max(clock.t + 1, read);
    for (const s of [base, mine]) {
      change?.(s.cwd(`${mark.agent}:${mark.sessionId}`), n);
      s.engine.emit("turn", mark);
    }
    await Promise.all([base.tracker.settled(), mine.tracker.settled()]);
  }
  return { base, mine };
}

/** Each record that names a file-change row names the row of exactly its own turn: same session, start and end. */
function linksAreExact(db: any) {
  const linked = db
    .prepare(
      `SELECT r.session, r.started_at, r.ended_at, c.session AS c_session, c.turn_at, c.end_at FROM turn_records r
       LEFT JOIN turn_changes c ON c.id = r.changes_id WHERE r.changes = 'recorded'`,
    )
    .all() as any[];
  for (const l of linked) assert.deepEqual([l.c_session, l.turn_at, l.end_at], [l.session, l.started_at, l.ended_at]);
  return linked.length;
}

test("with turn records kept, every agent's marks give the file-change rows a tracker alone gives, with times, without and mixed", async (context) => {
  // The comparison is of which turns are measured and when. Snapshots are stood in for: each tracker's own count.
  const counts = new WeakMap<object, number>();
  context.mock.method(WorkspaceSnapshots.prototype, "snapshot", async function (this: object) {
    counts.set(this, (counts.get(this) ?? 0) + 1);
    return `tree-${counts.get(this)}`;
  });
  context.mock.method(WorkspaceSnapshots.prototype, "diff", async (_cwd: string, from: string, to: string) => [
    { status: "M", path: `${from}..${to}.txt`, binary: false, added: 1, removed: 0 },
  ]);
  context.mock.method(WorkspaceSnapshots.prototype, "tidy", () => {});

  let compared = 0;
  let linked = 0;
  const all: TurnEvent[] = [];
  for (const [agent, marks] of LOGS) {
    const logged = marks();
    assert.ok(logged.filter((m) => m.phase === "start").length >= 3 && logged.filter((m) => m.phase === "end").length >= 2, `${agent}: the log marks turns`);
    assert.ok(
      logged.every((m) => typeof m.at === "number"),
      `${agent}: every mark has its time`,
    );
    all.push(...logged);
    for (const [way, read] of WAYS) {
      const reads = read(logged);
      const { base, mine } = await feed(reads);
      const expected = baseSpans(reads);
      assert.deepEqual(
        base.stored().map((r) => [r.session, r.turn_at, r.end_at]),
        expected,
        `${agent}, ${way}: the tracker alone follows the base branch's rules`,
      );
      assert.deepEqual(mine.stored(), base.stored(), `${agent}, ${way}`);
      if (way !== "dated an hour before the engine started") assert.ok(expected.length >= 2, `${agent}, ${way}: turns were measured`);
      else assert.equal(expected.length, 0);
      linked += linksAreExact(mine.db);
      compared += expected.length;
    }
    // The records were kept on that side all along.
    const { mine } = await feed(timed(logged));
    assert.ok((mine.db.prepare("SELECT COUNT(*) AS n FROM turn_records").get() as any).n >= 2, agent);
  }
  // Four sessions at once, their marks in the order of their times: each session's turns are its own.
  for (const [way, read] of WAYS) {
    const reads = read(all).sort((a, b) => a.read - b.read);
    const { base, mine } = await feed(reads);
    assert.deepEqual(mine.stored(), base.stored(), `four sessions, ${way}`);
    linked += linksAreExact(mine.db);
    compared += base.stored().length;
  }
  assert.ok(compared > 100, `${compared} rows compared`);
  assert.ok(linked > 20, `${linked} records name their own turn's row`);
});

test("a start with no time and an end with one: the turn's files are measured, with turn records kept as without", async () => {
  // Real snapshots, of a temporary folder. Grok's start mark has no time when its line carries none.
  const lines = grokLines().slice(0, 3);
  delete (lines[0].params._meta as any).agentTimestampMs;
  delete (lines[1].params._meta as any).agentTimestampMs;
  const marks = marksOf(grok, lines, join(root, "grok", "sessions", "ws", "g1", "updates.jsonl"));
  assert.deepEqual(
    marks.map((m) => [m.phase, m.at]),
    [
      ["start", undefined],
      ["start", undefined],
      ["end", SINCE + 8000],
    ],
  );
  const reads: Read[] = marks.map((mark, n) => ({ mark, read: SINCE + [1030, 1031, 8030][n] }));
  const { base, mine } = await feed(reads, (cwd, n) => {
    if (n === 2) writeFileSync(join(cwd, "a.txt"), "one\ntwo\n"); // the turn's work, before its end is read
  });
  const seen = (rows: any[]) => rows.map((r) => [r.session, r.turn_at, r.end_at, r.status, JSON.parse(r.files).map((f: any) => [f.path, f.added, f.removed])]);
  assert.deepEqual(seen(base.stored()), [["grok:g1", SINCE + 1030, SINCE + 8000, "complete", [["a.txt", 1, 0]]]]);
  assert.deepEqual(mine.stored(), base.stored());
});
