// File-change records are measured as they were before turn records existed, but for the differences written out
// below, each with its reason. What they were is held here as plain values: the turn marks and the `turn_changes`
// rows that `main` (4a9d09b, before turn records) gives for these logs, taken by running its own readers and its own
// tracker on them. So a reader that gains or loses a mark, a tracker whose rules drift, and wiring that hands on
// something else each show, on their own and together. Temporary ledgers and folders only. No agent is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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
const { TOGETHER_NOTE, TurnChanges } = await import("../src/turn-changes.ts");
const { WorkspaceSnapshots } = await import("../src/workspace-snapshots.ts");
const { TurnRecords, followTurns } = await import("../src/turn-records.ts");
type TurnEvent = import("../src/engine.ts").TurnEvent;

const SINCE = Date.UTC(2026, 11, 20, 12);
const iso = (ms: number) => new Date(SINCE + ms).toISOString();

/** A turn mark, as phase and time (ms after SINCE), and a measured turn, as start and end. */
type Mark = [phase: "start" | "end", at: number];
type Span = [start: number, end: number];

// --- Each agent's log, in its own format ---------------------------------------------------------------------------

const claudeLines = (cwd: string) => {
  const line = (ms: number, v: object) => ({ sessionId: "c1", timestamp: iso(ms), cwd, ...v });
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
    line(85_000, { type: "user", message: { role: "user", content: "[Request interrupted by user]" } }), // an older client's notice: no mark
    prompt(90_000, { promptSource: "typed", message: { role: "user", content: "[Request interrupted by user] is what it said. Why?" } }),
    duration(95_000),
  ];
};
const codexLines = (cwd: string) => {
  const event = (ms: number, payload: object) => ({ timestamp: iso(ms), type: "event_msg", payload });
  return [
    { timestamp: iso(0), type: "session_meta", payload: { id: "x1", timestamp: iso(0), cwd } },
    event(1000, { type: "task_started", turn_id: "t1" }),
    event(5000, { type: "task_complete", turn_id: "t1" }),
    event(10_000, { type: "task_started", turn_id: "t2" }),
    event(11_000, { type: "task_started", turn_id: "t3" }), // a second task a second later, the first not ended
    event(11_500, { type: "turn_aborted", turn_id: "t2", reason: "interrupted" }), // the first one's end, written late
    event(20_000, { type: "task_complete", turn_id: "t3", error: { codex_error_info: "other", message: "x" } }),
    event(30_000, { type: "task_started", turn_id: "t4" }),
    event(30_000, { type: "task_started", turn_id: "t5" }), // two ids in one millisecond
    event(36_000, { type: "task_complete", turn_id: "t5" }),
    event(40_000, { type: "task_started", turn_id: "t6" }),
    event(50_000, { type: "task_started", turn_id: "t7" }), // no end for the task before
    event(52_000, { type: "turn_aborted", turn_id: "t7", reason: "replaced" }),
  ];
};
const grokLines = (_cwd: string) => {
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
const deepseekLines = (cwd: string) => {
  const start = (ms: number, seq: number, turn: number) => ({ type: "turn/start", seq, time: SINCE + ms, data: { turn } });
  const end = (ms: number, seq: number, turn: number) => ({ type: "turn/end", seq, time: SINCE + ms, data: { turn, reason: { kind: "completed" } } });
  return [
    { type: "session", version: 4, id: "d1", cwd, createdAt: SINCE },
    start(1000, 1, 1),
    end(5000, 2, 1),
    start(9000, 3, 2),
    start(9500, 4, 2), // the same start again
    end(30_000, 5, 2),
    end(30_000, 6, 2), // the same end again
    start(40_000, 7, 3),
    start(40_750, 8, 4), // the next turn 750 ms later, the first not ended
    end(50_000, 9, 4),
    start(60_000, 10, 5),
    start(70_000, 11, 6), // no end for the turn before
    end(75_000, 12, 6),
  ];
};

// --- The same marks, read in different ways ------------------------------------------------------------------------

/** A mark as it is given (with its own time or none), and when it is read: one with no time of its own takes that. */
type Read = { phase: Mark[0]; at?: number; read: number };
const READ_LAG = 30;
const timed = (marks: Mark[], shift = 0): Read[] => marks.map(([phase, at]) => ({ phase, at, read: at + READ_LAG + shift }));
const without = (reads: Read[], which: (r: Read, n: number) => boolean): Read[] => reads.map((r, n) => (which(r, n) ? { ...r, at: undefined } : r));
const WAYS = {
  "as logged": (m: Mark[]) => timed(m),
  "with no times": (m: Mark[]) => without(timed(m), () => true),
  "starts without a time": (m: Mark[]) => without(timed(m), (r) => r.phase === "start"),
  "ends without a time": (m: Mark[]) => without(timed(m), (r) => r.phase === "end"),
  "every other mark without a time": (m: Mark[]) => without(timed(m), (_, n) => n % 2 === 0),
  "read twice": (m: Mark[]) => [...timed(m), ...timed(m, 100_000)],
  "read twice, the second time with no times": (m: Mark[]) => [...timed(m), ...without(timed(m, 100_000), () => true)],
  "dated an hour before the engine started": (m: Mark[]) => timed(m).map((r) => ({ ...r, at: r.at! - 3_600_000 })),
};
type Way = keyof typeof WAYS;

// --- What main gives for them --------------------------------------------------------------------------------------

/** For each log: the marks main's reader gives, and the turns main's tracker measures from them, read in each way. */
const MAIN: Record<"claude" | "codex" | "grok" | "deepseek", { marks: Mark[]; spans: Record<Way, Span[]> }> = {
  claude: {
    marks: [
      ["start", 1000],
      ["start", 1500],
      ["end", 9000],
      ["start", 20_000],
      ["start", 40_000],
      ["end", 45_100],
      ["start", 70_000],
      ["end", 80_000],
      ["end", 95_000],
    ],
    spans: {
      "as logged": [
        [1000, 9000],
        [20_000, 40_000],
        [40_000, 45_100],
        [70_000, 80_000],
      ],
      "with no times": [
        [1030, 9030],
        [20_030, 40_030],
        [40_030, 45_130],
        [70_030, 80_030],
      ],
      "starts without a time": [
        [1030, 9000],
        [20_030, 40_030],
        [40_030, 45_100],
        [70_030, 80_000],
      ],
      "ends without a time": [
        [1000, 9030],
        [20_000, 40_000],
        [40_000, 45_130],
        [70_000, 80_030],
      ],
      "every other mark without a time": [
        [1030, 9030],
        [20_000, 40_030],
        [40_030, 45_100],
        [70_030, 80_000],
      ],
      "read twice": [
        [1000, 9000],
        [20_000, 40_000],
        [40_000, 45_100],
        [70_000, 80_000],
        [1000, 9000],
        [20_000, 40_000],
        [40_000, 45_100],
        [70_000, 80_000],
      ],
      "read twice, the second time with no times": [
        [1000, 9000],
        [20_000, 40_000],
        [40_000, 45_100],
        [70_000, 80_000],
        [101_030, 109_030],
        [120_030, 140_030],
        [140_030, 145_130],
        [170_030, 180_030],
      ],
      "dated an hour before the engine started": [],
    },
  },
  codex: {
    marks: [
      ["start", 1000],
      ["end", 5000],
      ["start", 10_000],
      ["start", 11_000],
      ["end", 11_500],
      ["end", 20_000],
      ["start", 30_000],
      ["start", 30_000],
      ["end", 36_000],
      ["start", 40_000],
      ["start", 50_000],
      ["end", 52_000],
    ],
    spans: {
      "as logged": [
        [1000, 5000],
        [10_000, 11_500],
        [30_000, 36_000],
        [40_000, 50_000],
        [50_000, 52_000],
      ],
      "with no times": [
        [1030, 5030],
        [10_030, 11_530],
        [30_030, 36_030],
        [40_030, 50_030],
        [50_030, 52_030],
      ],
      "starts without a time": [
        [1030, 5000],
        [10_030, 11_500],
        [30_030, 36_000],
        [40_030, 50_030],
        [50_030, 52_000],
      ],
      "ends without a time": [
        [1000, 5030],
        [10_000, 11_530],
        [30_000, 36_030],
        [40_000, 50_000],
        [50_000, 52_030],
      ],
      "every other mark without a time": [
        [1030, 5000],
        [10_030, 11_530],
        [30_030, 36_030],
        [40_000, 50_030],
        [50_030, 52_000],
      ],
      "read twice": [
        [1000, 5000],
        [10_000, 11_500],
        [30_000, 36_000],
        [40_000, 50_000],
        [50_000, 52_000],
        [1000, 5000],
        [10_000, 11_500],
        [30_000, 36_000],
        [40_000, 50_000],
        [50_000, 52_000],
      ],
      "read twice, the second time with no times": [
        [1000, 5000],
        [10_000, 11_500],
        [30_000, 36_000],
        [40_000, 50_000],
        [50_000, 52_000],
        [101_030, 105_030],
        [110_030, 111_530],
        [130_030, 136_030],
        [140_030, 150_030],
        [150_030, 152_030],
      ],
      "dated an hour before the engine started": [],
    },
  },
  grok: {
    marks: [
      ["start", 1000],
      ["start", 1000],
      ["end", 8000],
      ["start", 20_000],
      ["end", 22_000],
      ["start", 30_000],
      ["start", 40_000],
      ["end", 48_000],
    ],
    spans: {
      "as logged": [
        [1000, 8000],
        [20_000, 22_000],
        [30_000, 40_000],
        [40_000, 48_000],
      ],
      "with no times": [
        [1030, 8030],
        [20_030, 22_030],
        [30_030, 40_030],
        [40_030, 48_030],
      ],
      "starts without a time": [
        [1030, 8000],
        [20_030, 22_000],
        [30_030, 40_030],
        [40_030, 48_000],
      ],
      "ends without a time": [
        [1000, 8030],
        [20_000, 22_030],
        [30_000, 40_000],
        [40_000, 48_030],
      ],
      "every other mark without a time": [
        [1030, 8030],
        [20_000, 22_030],
        [30_000, 40_030],
        [40_030, 48_000],
      ],
      "read twice": [
        [1000, 8000],
        [20_000, 22_000],
        [30_000, 40_000],
        [40_000, 48_000],
        [1000, 8000],
        [20_000, 22_000],
        [30_000, 40_000],
        [40_000, 48_000],
      ],
      "read twice, the second time with no times": [
        [1000, 8000],
        [20_000, 22_000],
        [30_000, 40_000],
        [40_000, 48_000],
        [101_030, 108_030],
        [120_030, 122_030],
        [130_030, 140_030],
        [140_030, 148_030],
      ],
      "dated an hour before the engine started": [],
    },
  },
  deepseek: {
    marks: [
      ["start", 1000],
      ["end", 5000],
      ["start", 9000],
      ["start", 9500],
      ["end", 30_000],
      ["end", 30_000],
      ["start", 40_000],
      ["start", 40_750],
      ["end", 50_000],
      ["start", 60_000],
      ["start", 70_000],
      ["end", 75_000],
    ],
    spans: {
      "as logged": [
        [1000, 5000],
        [9000, 30_000],
        [40_000, 50_000],
        [60_000, 70_000],
        [70_000, 75_000],
      ],
      "with no times": [
        [1030, 5030],
        [9030, 30_030],
        [40_030, 50_030],
        [60_030, 70_030],
        [70_030, 75_030],
      ],
      "starts without a time": [
        [1030, 5000],
        [9030, 30_000],
        [40_030, 50_000],
        [60_030, 70_030],
        [70_030, 75_000],
      ],
      "ends without a time": [
        [1000, 5030],
        [9000, 30_030],
        [40_000, 50_030],
        [60_000, 70_000],
        [70_000, 75_030],
      ],
      "every other mark without a time": [
        [1030, 5000],
        [9030, 30_030],
        [40_030, 50_030],
        [60_000, 70_030],
        [70_030, 75_000],
      ],
      "read twice": [
        [1000, 5000],
        [9000, 30_000],
        [40_000, 50_000],
        [60_000, 70_000],
        [70_000, 75_000],
        [1000, 5000],
        [9000, 30_000],
        [40_000, 50_000],
        [60_000, 70_000],
        [70_000, 75_000],
      ],
      "read twice, the second time with no times": [
        [1000, 5000],
        [9000, 30_000],
        [40_000, 50_000],
        [60_000, 70_000],
        [70_000, 75_000],
        [101_030, 105_030],
        [109_030, 130_030],
        [140_030, 150_030],
        [160_030, 170_030],
        [170_030, 175_030],
      ],
      "dated an hour before the engine started": [],
    },
  },
};

/**
 * What differs now, and why (CHANGELOG.md, Unreleased, says the same). First, in what is measured of the marks main
 * gave: a turn already measured is not measured again when its marks are read again. On main it got a second row,
 * of whatever had changed in its folder by then.
 */
const MEASURED_ONCE: Way = "read twice";

/**
 * Then, for the two agents whose logs name their turns, two that begin less than two seconds apart are two turns. On
 * main they were one, which ended with whichever end came first.
 */
const CODEX_NOW: { spans: Span[] } = {
  spans: [
    [1000, 5000],
    [10_000, 11_000], // on main [10_000, 11_500], and nothing for the task that ran to 20_000
    [11_000, 20_000],
    [30_000, 36_000], // two that began in one millisecond: the first lasted no time, and has nothing to measure
    [40_000, 50_000],
    [50_000, 52_000],
  ],
};
const DEEPSEEK_NOW: { spans: Span[] } = {
  spans: [
    [1000, 5000],
    [9000, 30_000],
    [40_000, 40_750], // on main one, [40_000, 50_000]
    [40_750, 50_000],
    [60_000, 70_000],
    [70_000, 75_000],
  ],
};

/**
 * And in Claude Code's log, more marks. A turn the user stopped, and one whose request failed, end where the log
 * says so, not at the next prompt or a later line. A background task's result starts a turn, as the work it starts
 * is one. A prompt that quotes the stop notice, and is marked as sent by someone, is a prompt.
 */
const CLAUDE_NOW: { marks: Mark[]; spans: Span[] } = {
  marks: [
    ["start", 1000],
    ["start", 1500],
    ["end", 9000],
    ["start", 20_000],
    ["end", 26_000], // new: the stop notice
    ["start", 40_000],
    ["end", 45_000], // new: the failed request
    ["end", 45_100],
    ["start", 60_000], // new: the background task's result
    ["start", 70_000],
    ["end", 80_000],
    ["start", 90_000], // new: the prompt that quotes the notice
    ["end", 95_000],
  ],
  spans: [
    [1000, 9000],
    [20_000, 26_000], // on main to 40_000
    [40_000, 45_000], // on main to 45_100
    [60_000, 70_000], // not on main
    [70_000, 80_000],
    [90_000, 95_000], // not on main
  ],
};

const LOGS = [
  { id: "claude", session: "c1", agent: claude, lines: claudeLines, path: join(root, "claude", "projects", "p", "c1.jsonl"), now: CLAUDE_NOW },
  { id: "codex", session: "x1", agent: codex, lines: codexLines, path: join(root, "codex", "sessions", "rollout-x1.jsonl"), now: CODEX_NOW },
  { id: "grok", session: "g1", agent: grok, lines: grokLines, path: join(root, "grok", "sessions", "ws", "g1", "updates.jsonl"), now: undefined },
  {
    id: "deepseek",
    session: "d1",
    agent: deepseek,
    lines: deepseekLines,
    path: join(root, "dsh", "sessions", "ws", "d1", "session.v4.jsonl"),
    now: DEEPSEEK_NOW,
  },
] as const;

/** Every turn mark an agent's reader gives for these log lines. */
function marksOf(agent: any, lines: any[], path: string): Array<{ phase: "start" | "end"; at?: number }> {
  const out: Array<{ phase: "start" | "end"; at?: number }> = [];
  const sink = new Proxy({ turn: (m: any) => out.push(m) } as any, { get: (target, key) => target[key] ?? (() => {}) });
  const state = {};
  for (const [n, v] of lines.entries()) agent.parseLine(v, { path, offset: n, state }, sink);
  return out;
}

let made = 0;
/** A ledger with the four sessions, each in a folder of its own, and a tracker over it on a clock the test moves. */
function side(clock: { t: number }, agents: any[], wire: (engine: any, db: any, tracker: any) => void) {
  const n = made++;
  const db = openDb(":memory:");
  const cwd = (id: string) => join(root, `ws-${n}`, id);
  for (const { id, session } of LOGS) {
    mkdirSync(cwd(id), { recursive: true });
    writeFileSync(join(cwd(id), "a.txt"), "one\n");
    db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES (?, ?, ?, ?)").run(`${id}:${session}`, id, session, cwd(id));
  }
  const engine = new Engine(db, agents);
  const tracker = new TurnChanges(db, engine, join(root, `data-${n}`), SINCE, () => clock.t);
  trackers.push(tracker);
  wire(engine, db, tracker);
  const stored = () => db.prepare("SELECT session, turn_at, end_at, status, note, files FROM turn_changes ORDER BY id").all() as any[];
  const spans = (key: string): Span[] =>
    stored()
      .filter((r) => r.session === key)
      .map((r) => [r.turn_at - SINCE, r.end_at - SINCE]);
  return { db, engine, tracker, stored, spans, cwd };
}
/** The tracker on its own, given every mark as main's main.ts gives it. */
const alone = (clock: { t: number }) => side(clock, [], (engine, _db, tracker) => engine.on("turn", (e: TurnEvent) => tracker.onTurn(e)));
/** main.ts now: the turn records beside the tracker. */
const withRecords = (clock: { t: number }, agents: any[] = []) =>
  side(clock, agents, (engine, db, tracker) => followTurns(engine, new TurnRecords(db, { since: SINCE, now: () => clock.t }), tracker));

type Given = { mark: TurnEvent; read: number };
const given = (log: (typeof LOGS)[number], reads: Read[]): Given[] =>
  reads.map(({ phase, at, read }) => ({ mark: { agent: log.id, sessionId: log.session, phase, at: at === undefined ? undefined : SINCE + at }, read }));

/** Gives both sides each mark at the same moment, as the engine gives one, and lets what it started finish. */
async function feed(marks: Given[], change?: (cwd: string, n: number) => void) {
  const clock = { t: SINCE };
  const base = alone(clock);
  const mine = withRecords(clock);
  for (const [n, { mark, read }] of marks.entries()) {
    clock.t = SINCE + read;
    for (const s of [base, mine]) {
      change?.(s.cwd(mark.agent), n);
      s.engine.emit("turn", mark); // inside the read of the log
      s.engine.emit("turns", [mark]); // once that read is stored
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

/** The comparison is of which turns are measured and when. Snapshots are stood in for: each tracker's own count. */
function stubSnapshots(context: any) {
  const counts = new WeakMap<object, number>();
  context.mock.method(WorkspaceSnapshots.prototype, "snapshot", async function (this: object) {
    counts.set(this, (counts.get(this) ?? 0) + 1);
    return `tree-${counts.get(this)}`;
  });
  context.mock.method(WorkspaceSnapshots.prototype, "diff", async (_cwd: string, from: string, to: string) => [
    { status: "M", path: `${from}..${to}.txt`, binary: false, added: 1, removed: 0 },
  ]);
  context.mock.method(WorkspaceSnapshots.prototype, "tidy", () => {});
}

test("each agent's reader gives the turn marks main's reader gave, but for the four in Claude Code's log that are meant", () => {
  for (const log of LOGS) {
    const got = marksOf(log.agent, log.lines("C:\\work"), log.path).map((m) => [m.phase, m.at! - SINCE]);
    assert.deepEqual(got, log.id === "claude" ? CLAUDE_NOW.marks : MAIN[log.id].marks, log.agent.name);
  }
  // Nothing main gave is gone: what is meant is only added.
  const now = CLAUDE_NOW.marks.map(String);
  assert.deepEqual(
    MAIN.claude.marks.filter((m) => !now.includes(String(m))),
    [],
  );
  assert.equal(CLAUDE_NOW.marks.length, MAIN.claude.marks.length + 4);
});

test("main's marks give main's file-change rows, with turn records kept and without, with times, without and mixed", async (context) => {
  stubSnapshots(context);
  let compared = 0;
  // By its record a turn is known to have been over before its folder was read. Then it is measured together with the one
  // right before it, which the tracker alone doesn't do: the same turn, and what it says of it is its own.
  let together = 0;
  const rows = (one: any[], other: any[]) =>
    one.map((r, n) => {
      if (![r, other[n]].some((x) => x?.note === TOGETHER_NOTE)) return r;
      together++;
      return { ...r, note: TOGETHER_NOTE, files: "" };
    });
  let linked = 0;
  for (const way of Object.keys(WAYS) as Way[]) {
    const all: Given[] = [];
    for (const log of LOGS) {
      const key = `${log.id}:${log.session}`;
      const main = MAIN[log.id];
      const marks = given(log, WAYS[way](main.marks));
      all.push(...marks);
      const { base, mine } = await feed(marks);
      assert.deepEqual(base.spans(key), main.spans[way], `${log.agent.name}, ${way}: the tracker alone`);
      const once: number | undefined = way === MEASURED_ONCE ? main.spans["as logged"].length : undefined;
      const [got, its]: any[][] = [mine.stored(), base.stored().slice(0, once)];
      assert.deepEqual(rows(got!, its!), rows(its!, got!), `${log.agent.name}, ${way}: with turn records beside it`);
      linked += linksAreExact(mine.db);
      compared += main.spans[way].length;
      if (way === "as logged") assert.ok((mine.db.prepare("SELECT COUNT(*) AS n FROM turn_records").get() as any).n >= 3, "the records were kept all along");
    }
    // Four sessions at once, their marks in the order they are read: each session's turns are its own.
    const { base, mine } = await feed(all.sort((a, b) => a.read - b.read));
    for (const log of LOGS) assert.deepEqual(base.spans(`${log.id}:${log.session}`), MAIN[log.id].spans[way], `four sessions, ${way}: ${log.agent.name}`);
    // (Of the marks read twice, all of the first reading come before any of the second.)
    const once: number | undefined = way === MEASURED_ONCE ? LOGS.reduce((n, log) => n + MAIN[log.id].spans["as logged"].length, 0) : undefined;
    const [got, its]: any[][] = [mine.stored(), base.stored().slice(0, once)];
    assert.deepEqual(rows(got!, its!), rows(its!, got!), `four sessions, ${way}`);
    linked += linksAreExact(mine.db);
  }
  assert.ok(compared > 100, `${compared} rows compared`);
  assert.ok(together > 0 && together < compared / 4, `${together} of them measured together with the one before`);
  assert.ok(linked > 40, `${linked} records name their own turn's row`);
});

test("each agent's log, read by the engine as main.ts runs it, gives the file-change rows main gave, but for the ones that are meant", async (context) => {
  stubSnapshots(context);
  for (const log of LOGS) {
    const key = `${log.id}:${log.session}`;
    const expected = log.now?.spans ?? MAIN[log.id].spans["as logged"];
    for (const way of ["a line at a time", "all at once"] as const) {
      const clock = { t: SINCE };
      const mine = withRecords(clock, [log.agent]);
      const lines = log.lines(mine.cwd(log.id)).map((l) => JSON.stringify(l) + "\n");
      rmSync(log.path, { force: true });
      mkdirSync(dirname(log.path), { recursive: true });
      if (log.id === "grok") writeFileSync(join(dirname(log.path), "summary.json"), JSON.stringify({ info: { cwd: mine.cwd(log.id) } }));
      for (const text of way === "all at once" ? [lines.join("")] : lines) {
        appendFileSync(log.path, text);
        clock.t += 1;
        mine.engine.discover();
        mine.engine.poll();
        await mine.tracker.settled();
      }
      assert.deepEqual(mine.spans(key), expected, `${log.agent.name}, ${way}`);
      // (A turn read whole was over before its folder was looked at: its row is main's, and its record says none.)
      const linked = linksAreExact(mine.db);
      assert.ok(way === "all at once" ? linked === 0 : linked >= 2, `${log.agent.name}, ${way}: ${linked} records name their rows`);
    }
  }
});

test("a start with no time and an end with one: the turn's files are measured, with turn records kept as without", async () => {
  // Real snapshots, of a temporary folder. Grok's start mark has no time when its line carries none.
  const log = LOGS[2];
  const lines = grokLines("").slice(0, 3);
  delete (lines[0].params._meta as any).agentTimestampMs;
  delete (lines[1].params._meta as any).agentTimestampMs;
  const marks = marksOf(grok, lines, log.path);
  assert.deepEqual(
    marks.map((m) => [m.phase, m.at]),
    [
      ["start", undefined],
      ["start", undefined],
      ["end", SINCE + 8000],
    ],
  );
  const reads = marks.map((m, n) => ({ phase: m.phase, at: m.at === undefined ? undefined : m.at - SINCE, read: [1030, 1031, 8030][n] }));
  const { base, mine } = await feed(given(log, reads), (cwd, n) => {
    if (n === 2) writeFileSync(join(cwd, "a.txt"), "one\ntwo\n"); // the turn's work, before its end is read
  });
  const seen = (rows: any[]) => rows.map((r) => [r.session, r.turn_at, r.end_at, r.status, JSON.parse(r.files).map((f: any) => [f.path, f.added, f.removed])]);
  assert.deepEqual(seen(base.stored()), [["grok:g1", SINCE + 1030, SINCE + 8000, "complete", [["a.txt", 1, 0]]]]);
  assert.deepEqual(mine.stored(), base.stored());
});
