// The rules the turn records and the file-change tracker keep between them (src/turn-records.ts, at its top), held
// to over generated histories. Each history is a few turns of one session as they really happen, one thing after
// another: the agent writes its log as they do, and the engine reads it as main.ts runs it. What the records and the
// measurements say is held against what really happened and when (Turn, World), after every step of the engine's:
//
// - what they say is true: a turn said to be finished is finished, and one said to be interrupted was cut off; it
//   ended by the time given; and one whose files are said to be measured was running at its first snapshot;
// - where the log tells how a turn ended, that is what the record says. Only where it can't be told, for a reason
//   named here (toldApart), the record may say `unknown`, and nothing else that isn't so;
// - a line that nobody could read makes it `unknown` for exactly the turns it touches (touched), and for no other;
// - readThrough is the time of the last read of the session's own log that reached its end with all of it recorded,
//   and moves with nothing else.
//
// On the way there are:
// - marks written again, split between reads, a line half written when it is read;
// - the client's own turn names there, missing, or used again;
// - the computer's clock set back and forward at any point;
// - the session's folder changing from turn to turn;
// - the agent dying at any point, and going on later, with what its client leaves behind of the process: a registry
//   that still names a dead one, or never named the one that runs now, looked at by the engine or not;
// - ends written after the next turn began, with the time they are written or their own, and ends with no time;
// - snapshots that take a while;
// - a second copy of the log that appears, and is gone again;
// - a session that goes on in a copy of its log, so that each of the two has lines the other hasn't, with times out of
//   order; that copy can't be read at first, or is found only later, whatever becomes of the process meanwhile;
// - a read undone at any point, at its start or at its last write;
// - a line too long to hold at any point, one that can still be read and one that can't;
// - the records not writable for a while, and the engine started again, at once or after whole turns;
// - an upgrade at any point: until then an engine reads the log that has no turn records;
// - a sub-agent's log beside the session's own (Claude Code), also one with lines that nobody can read;
// - weeks that pass at any point, to one side and the other of the 30 days that records are kept, with the upkeep
//   where main.ts runs it.
//
// The word on the session's process is the integrations' own (turnEvidence), over a table of processes the test keeps.
//
// The seed is fixed: a failure names its history, and AC_TURN_RULES_ONLY=<name> runs that one alone, and tells it.
// AC_TURN_RULES_SEED=<number> makes other histories, to look for an order of events these don't have.
// Temporary ledgers and folders only. No agent is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-turn-rules-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.GROK_BOT_DIR = join(root, "grok-bot-none");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.GROK_HOME = join(root, "grok");
process.env.DSH_HOME = join(root, "dsh");

const { openDb, tidyLedger, TURN_CHANGES_KEEP_MS } = await import("../src/db.ts");
const { noteFilesRead } = await import("../src/migrations.ts");
const { Engine } = await import("../src/engine.ts");
const { claude } = await import("../src/agents/claude.ts");
const { codex } = await import("../src/agents/codex.ts");
const { grok } = await import("../src/agents/grok.ts");
const { deepseek } = await import("../src/agents/deepseek.ts");
const { TOGETHER_NOTE, TurnChanges } = await import("../src/turn-changes.ts");
const { WorkspaceSnapshots } = await import("../src/workspace-snapshots.ts");
const { heardTo, readLongLine } = await import("../src/turn-marks.ts");
const { TurnRecords, followTurns, readThrough, tidyTurns } = await import("../src/turn-records.ts");
const { claudeTurnEvidence } = await import("../src/messaging/integrations/claude.ts");
const { codexIntegration } = await import("../src/messaging/integrations/codex.ts");
const { grokTurnEvidence } = await import("../src/messaging/integrations/grok.ts");
const { deepseekTurnEvidence } = await import("../src/messaging/integrations/deepseek.ts");
const { ClaudeChannel } = await import("../src/claude-channel.ts");
const { ProcessEvidence } = await import("../src/live.ts");

/** Long enough ago for a history of months to be over by now. */
const T = Date.UTC(2025, 11, 20, 12);
const DAY = 24 * 60 * 60_000;
const SEED = Number(process.env.AC_TURN_RULES_SEED ?? 20261223);
const FOLDERS = ["ws-a", "ws-b", "ws-c"].map((n) => join(root, n));
for (const dir of FOLDERS) mkdirSync(dir, { recursive: true });
// readLongLine keeps 1/64 of a chunk per JSON string. Allow for UTF-8 and escaped Windows separators in
// the folder, even under a deep temporary root. Only the generated note should meet the cut.
const KEPT = Math.max(128, ...FOLDERS.map((dir) => Buffer.byteLength(JSON.stringify(dir)) - 2));
const CHUNK = KEPT * 64;
const iso = (ms: number) => new Date(T + ms).toISOString();

/** Repeatable random numbers (mulberry32). */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1));
  return { chance: (p: number) => next() < p, int, pick: <X>(of: readonly X[]): X => of[int(0, of.length - 1)] };
}
type Random = ReturnType<typeof random>;

// --- Each agent's log ----------------------------------------------------------------------------------------------

interface Format {
  agent: import("../src/agents/types.ts").Agent;
  /** The client names its turns: by an id of the turn's own, by a number it may use again, or not at all. */
  names: "id" | "number" | "none";
  /** Each line says which folder the session is in. Elsewhere the log says it once. */
  folders: boolean;
  /** The client leaves its process's name behind when it dies, and doesn't name every process. */
  leaves: boolean;
  path: string;
  /** Where a second copy of the log stands, when there is one. */
  copy: string;
  /** Where a sub-agent's log stands, for a client that writes one beside the session's. */
  beside?: string;
  head: object[];
  start(at: number, name: string, cwd: string): Record<string, any>;
  end(at: number, name: string, cwd: string): Record<string, any>;
  other(at: number, cwd: string): Record<string, any>;
}

/** One session's log, in each agent's format, and Codex's as an older client wrote it, without turn ids. */
function formats(id: string, home: string): Record<string, Format> {
  const codexLog = (names: "id" | "none"): Format => {
    const event = (at: number, payload: object) => ({ timestamp: iso(at), type: "event_msg", payload });
    const turn = (name: string) => (names === "id" ? { turn_id: name } : {});
    return {
      agent: codex,
      names,
      folders: false,
      leaves: false,
      path: join(root, "codex", "sessions", `rollout-${id}.jsonl`),
      copy: join(root, "codex", "archived_sessions", `rollout-${id}.jsonl`),
      head: [{ timestamp: iso(0), type: "session_meta", payload: { id, timestamp: iso(0), cwd: home } }],
      start: (at, name) => event(at, { type: "task_started", ...turn(name) }),
      end: (at, name) => event(at, { type: "task_complete", ...turn(name) }),
      other: (at) => event(at, { type: "agent_message" }),
    };
  };
  const update = (at: number, sessionUpdate: string, extra: object = {}) => ({
    method: "session/update",
    params: { sessionId: id, update: { sessionUpdate, ...extra }, _meta: { agentTimestampMs: T + at } },
  });
  const harness = (at: number, type: string, data: object) => ({ type, seq: 1, time: T + at, data });
  return {
    claude: {
      agent: claude,
      names: "none",
      folders: true,
      leaves: false,
      path: join(root, "claude", "projects", "p", `${id}.jsonl`),
      copy: join(root, "claude", "projects", "q", `${id}.jsonl`),
      beside: join(root, "claude", "projects", "p", id, "subagents", "agent-a.jsonl"),
      head: [],
      start: (at, _name, cwd) => ({ sessionId: id, type: "user", timestamp: iso(at), cwd, message: { role: "user", content: "go" } }),
      end: (at, _name, cwd) => ({ sessionId: id, type: "system", subtype: "turn_duration", timestamp: iso(at), cwd, durationMs: 1 }),
      other: (at, cwd) => ({ sessionId: id, type: "progress", timestamp: iso(at), cwd }),
    },
    codex: codexLog("id"),
    "codex without turn ids": codexLog("none"),
    grok: {
      agent: grok,
      names: "none",
      folders: false,
      leaves: true,
      path: join(root, "grok", "sessions", encodeURIComponent(home), id, "updates.jsonl"),
      copy: join(root, "grok", "sessions", "old", encodeURIComponent(home), id, "updates.jsonl"),
      head: [],
      start: (at) => update(at, "user_message_chunk", { content: { type: "text", text: "x" } }),
      end: (at) => update(at, "turn_completed", { stop_reason: "end_turn" }),
      other: (at) => update(at, "agent_message_chunk"),
    },
    deepseek: {
      agent: deepseek,
      names: "number",
      folders: false,
      leaves: true,
      path: join(root, "dsh", "sessions", "ws", id, "session.v4.jsonl"),
      copy: join(root, "dsh", "sessions", "old", id, "session.v4.jsonl"),
      head: [{ type: "session", version: 4, id, cwd: home, createdAt: T }],
      start: (at, name) => harness(at, "turn/start", { turn: Number(name) }),
      end: (at, name) => harness(at, "turn/end", { turn: Number(name), reason: { kind: "completed" } }),
      other: (at) => harness(at, "note", {}),
    },
  };
}

// --- What happens --------------------------------------------------------------------------------------------------

/** The time there really is, and the time the computer's clock shows, which is set back and forward. */
class World {
  /** Milliseconds that have passed. */
  r = 1000;
  private order = 0;
  private readonly settings = [{ from: 0, by: 0 }];

  now = () => T + this.shows();
  ticks = () => this.r;
  /** What the clock shows, in milliseconds after T. */
  shows() {
    return this.r + this.settings.at(-1)!.by;
  }
  wait(ms: number) {
    this.r += ms;
  }
  set(by: number) {
    this.settings.push({ from: this.r, by: this.settings.at(-1)!.by + by });
  }
  /** Something happens: when, and as the how manieth. */
  moment() {
    return { r: this.r, order: ++this.order };
  }
  /** How often the clock was set, and when last. */
  get sets() {
    return this.settings.length - 1;
  }
  get lastSet() {
    return this.settings.at(-1)!.from;
  }
  /** Whether the clock showed this time at some moment from `from` on. */
  showed(time: number, from: number) {
    return this.settings.some((s, n) => {
      const r = time - s.by;
      return r >= Math.max(s.from, from) && r <= (this.settings[n + 1]?.from ?? this.r);
    });
  }
  /** The latest time it showed between two moments. */
  latest(from: number, to: number) {
    return Math.max(
      ...this.settings
        .map((s, n) => ({ a: Math.max(s.from, from), b: Math.min(this.settings[n + 1]?.from ?? to, to), by: s.by }))
        .filter((s) => s.a <= s.b)
        .map((s) => s.b + s.by),
    );
  }
}
type Moment = ReturnType<World["moment"]>;

/** A line of the log. */
interface Line {
  /** What it is, in a word, for a failure to tell. */
  what: string;
  text: string;
  phase?: "start" | "end";
  /** The turn it is of, and the name it gives it. */
  turn?: Turn;
  name?: string;
  /** The time it gives. */
  stamp?: number;
  /** It is too long to be read at all. */
  unread?: true;
  /** It is an earlier line, written again. */
  again?: true;
  /** It was longer than the engine's chunk before the upgrade, which that engine skipped. */
  skipped?: true;
  /** The read that took it in, by its number. */
  readIn?: number;
  /** It was read before the upgrade. */
  old?: true;
  /** It stands only in the copy that the session went on in. */
  moved?: true;
}
/** A turn as it really is. */
interface Turn {
  name: string;
  cwd: string;
  began: Moment;
  /** When it ended, and how: as its log says it, or cut off with its process, or in a way nobody writes down. */
  ended?: Moment;
  how?: "finished" | "cut off" | "silent";
  /** The line that tells of its start to the engine that has turn records, if any does, and the one that tells of its end. */
  start?: Line;
  end?: Line;
  /** When its process began, by the clock as it was then. */
  opened: number;
  /** The next line was half written when its start was read. */
  cut?: true;
  /** The engine run that read its start, and whether it saw the turn's process running, and that after its first snapshot. */
  run?: number;
  seen?: { run: number; measured: boolean };
  /** Its record or its measurement met a ledger that couldn't be written: its record may name no row. */
  unlinked?: true;
  /** Its files can't be compared: an engine that measured it stopped before it ended. */
  left?: true;
  /** The engine looked at it when it had been open for longer than records are kept. */
  aged?: true;
}

/** What a history has in it. One thing at a time, or several at once. */
const FEATURES = [
  "repeats",
  "clock",
  "split",
  "deaths",
  "processes",
  "late ends",
  "undone",
  "long lines",
  "unreadable lines",
  "untimed",
  "slow snapshots",
  "copies",
  "moves",
  "unwritable",
  "restarts",
  "downtime",
  "upgrade",
  "sub-agents",
  "weeks",
] as const;
type Feature = (typeof FEATURES)[number];

const lineOf = (v: object) => JSON.stringify(v) + "\n";
/** Too long to hold, for one text in it: read with the text cut. With characters a cut could break, at its edge. */
const long = (r: Random, v: Record<string, any>) => ({ v: 1, ...v, note: "x".repeat(r.int(KEPT - 28, KEPT + 7)) + '\\"\u00e9\u{1f600}\n'.repeat(CHUNK / 8) });
/** Too long to hold however it is cut: nothing in it is long, there is only too much of it. */
const unreadable = (v: Record<string, any>) => ({ ...v, rows: Array(CHUNK).fill(1) });

test("long generated lines preserve the working directory while cutting the oversized text", () => {
  const r = random(SEED);
  const read = (value: object) => {
    const bytes = Buffer.from(lineOf(value));
    assert.ok(bytes.length > CHUNK);
    return readLongLine((into, at) => bytes.copy(into, 0, at), 0, bytes.length, CHUNK).record;
  };
  for (const cwd of FOLDERS) {
    const value = long(r, { cwd });
    const record = read(value);
    assert.ok(record);
    const kept = JSON.parse(record);
    assert.equal(kept.cwd, cwd);
    assert.ok(kept.note.length < value.note.length && value.note.startsWith(kept.note));
    assert.equal(read(unreadable({ cwd })), undefined);
  }
});

/** A session id made of the history's name: Codex and Grok only take ids of this form. */
const idOf = (name: string) => `0190aaaa-0000-7000-8000-${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;

// --- What the log can tell -----------------------------------------------------------------------------------------

/**
 * Whether a line that nobody could read may have told how this turn ended, which nobody can know then: it was its
 * end; or, where no name is one turn's alone, it stands between the turn's start and its end, and may have ended it
 * and begun another; or it stands anywhere before an end that is dated before the turn began, and may have been the
 * start of the turn that such an end is of.
 */
function touched(log: Line[], turn: Turn, names: Format["names"]): boolean {
  const { end } = turn;
  if (!end) return log.some((l) => l.unread && l.phase === "end" && l.turn === turn);
  if (names === "id") return false;
  const before = log.slice(0, log.indexOf(end));
  const back = end.stamp !== undefined && end.stamp < turn.start!.stamp!;
  return (back ? before : before.slice(before.indexOf(turn.start!))).some((l) => l.unread);
}

/** Whether the engine has read this very mark before: not where that was before the upgrade, or it couldn't be read. */
const known = (log: Line[], line: Line) =>
  log.slice(0, log.indexOf(line)).some((l) => l.phase === line.phase && l.name === line.name && l.stamp === line.stamp && !l.old && !l.unread);

/**
 * Whether a reader of the log, of which every line can be read, can know that the turn's end line is its end, and not
 * something else that would look the same. A name that is one turn's alone always says it. Otherwise the line must be
 * the turn's by its place and its time, with no other story to it. `before`: what the log said of its turns up to
 * this time isn't known, for it was read before the upgrade or too long ago.
 */
function toldApart(log: Line[], turn: Turn, names: Format["names"], before = Number.NEGATIVE_INFINITY): boolean {
  if (names === "id") return true;
  if (!turn.start) return false; // before the upgrade
  // With no time, or one from before the turn began, it may be of a turn from then.
  if (before > Number.NEGATIVE_INFINITY && !(turn.end!.stamp! >= turn.start!.stamp!)) return false;
  const { end } = turn;
  const at = log.indexOf(end!);
  const from = log.indexOf(turn.start!);
  const until = log.slice(0, at);
  // The next turn's start stands before it: with no name, it looks like that one's end.
  if (names === "none" && until.slice(from + 1).some((l) => l.phase === "start" && l.turn !== turn && !known(log, l))) return false;
  /** Another turn that the line could be the late end of: one it may name, with no end in the log until here. */
  const other = until.some(
    (l) =>
      l.phase === "start" &&
      l.turn !== turn &&
      (names === "none" || l.name === end!.name) &&
      !(l.turn!.end && until.includes(l.turn!.end) && toldApart(log, l.turn!, names)),
  );
  const since = until.slice(from + 1);
  // And a start from then may be another turn's, that began with the clock set back.
  if (names === "none" && since.some((l) => l.phase === "start" && l.stamp! <= before)) return false;
  // It is dated before the turn began. The clock was set back, or it is that other turn's.
  if (end!.stamp !== undefined && end!.stamp < turn.start!.stamp! && other) return false;
  // It has no time, and an end like it stands before it: it may be that one, written again.
  if (names === "number") return end!.stamp !== undefined || !until.some((l) => l.phase === "end" && l.name === end!.name && l.stamp === undefined);
  // With no name either, it may be any turn's. So may one before it have been: then the turn may have been over, and
  // another begun.
  return (
    end!.stamp !== undefined &&
    !since.some((l) => l.phase === "end" && (l.stamp === undefined || ((!known(log, l) || l.stamp <= before) && l.stamp < turn.start!.stamp!)))
  );
}

/**
 * Whether nothing in the log speaks against a turn having been cut off: no line that may be its end, or be the start
 * of another. `before`: marks from by then may be read again without being known.
 */
function plainlyOpen(log: Line[], turn: Turn, names: Format["names"], doubts: boolean, before: number): boolean {
  const from = log.indexOf(turn.start!);
  const since = log.slice(from + 1);
  // What is known of a line passed over is the read it was in, and the newest time in the log by then.
  const unread = log.some(
    (l, n) =>
      l.unread && (n > from || doubts || l.readIn === turn.start!.readIn || turn.start!.stamp! <= Math.max(...log.slice(0, n).map((x) => x.stamp ?? 0))),
  );
  if (unread || since.some((l) => l.phase === "start" && l.stamp! <= before)) return false;
  return names === "id" || !since.some((l) => l.phase === "end" && (l.stamp === undefined || !known(log, l) || l.stamp <= before));
}

// --- Living it -----------------------------------------------------------------------------------------------------

/** The snapshots under way, each done when it is let be; and of each one done, its folder and moment. */
const taking: Array<{ asked: Moment; done: () => void }> = [];
/** How many turns were found measured together with the one before them. */
let together = 0;
const taken = new Map<string, { cwd: string; asked: Moment; at: Moment }>();
let world = new World();

/** Stands in for the git work: a snapshot is of its folder at the moment it is done. */
function stubSnapshots(context: any) {
  let n = 0;
  context.mock.method(
    WorkspaceSnapshots.prototype,
    "snapshot",
    (cwd: string) =>
      new Promise<string>((resolve) => {
        const asked = world.moment();
        const done = () => {
          taken.set(`#${++n}`, { cwd, asked, at: world.moment() });
          resolve(`#${n}`);
        };
        taking.push({ asked, done });
      }),
  );
  context.mock.method(WorkspaceSnapshots.prototype, "diff", async (_cwd: string, from: string, to: string) => [
    { status: "M", path: `${from} ${to}`, binary: false, added: 1, removed: 0 },
  ]);
  context.mock.method(WorkspaceSnapshots.prototype, "tidy", () => {});
}

const UNDO = {
  "at a mark": `
    CREATE TRIGGER undo_record BEFORE INSERT ON turn_records BEGIN SELECT RAISE(ABORT, 'undone'); END;
    CREATE TRIGGER undo_end BEFORE UPDATE OF ended ON turn_records BEGIN SELECT RAISE(ABORT, 'undone'); END;
    CREATE TRIGGER undo_kept BEFORE INSERT ON turn_marks WHEN NEW.waiting = 1 BEGIN SELECT RAISE(ABORT, 'undone'); END;`,
  "at the end": "CREATE TRIGGER undo_offset BEFORE UPDATE OF offset ON files BEGIN SELECT RAISE(ABORT, 'undone'); END;",
};
const REDO = "DROP TRIGGER IF EXISTS undo_record; DROP TRIGGER IF EXISTS undo_end; DROP TRIGGER IF EXISTS undo_kept; DROP TRIGGER IF EXISTS undo_offset;";
const UNWRITABLE = `
  CREATE TRIGGER no_record BEFORE INSERT ON turn_records BEGIN SELECT RAISE(ABORT, 'not now'); END;
  CREATE TRIGGER no_change BEFORE UPDATE ON turn_records BEGIN SELECT RAISE(ABORT, 'not now'); END;`;
const WRITABLE = "DROP TRIGGER no_record; DROP TRIGGER no_change;";

/** What the agent's client shows of its process, and the processes there are. `running`: it is in a turn. */
function clients(db: ReturnType<typeof openDb>, format: Format, id: string, key: string, running: () => boolean) {
  /** Each process that runs, and when it started, as the clock showed it. */
  const table = new Map<number, number>();
  const channel = new ClaudeChannel(join(root, "channel"));
  const registry = join(root, "grok", "active_sessions.json");
  const checkIn = join(channel.dir, "sessions", `${id}.json`);
  for (const file of [registry, checkIn]) mkdirSync(dirname(file), { recursive: true });
  writeFileSync(registry, "[]");
  let pid = 0;
  let listed = false;
  const log = () => db.prepare("SELECT updated_at AS at FROM sessions WHERE key = ?").get(key) as { at: number } | undefined;
  /** The plugin in the Harness says every few seconds that the session is open. */
  const speak = () => {
    if (listed && table.has(pid) && format.agent === deepseek) writeFileSync(checkIn, JSON.stringify({ at: world.now(), host: pid }));
  };
  return {
    speak,
    alive: () => table.has(pid),
    /** When its process began, as the clock showed it then: that is what Windows says of it from then on. */
    opened: () => table.get(pid)! - T,
    /**
     * Its client names the process it runs in now. (Not one that began later than the Harness says it had the session open
     * in it, as the clock was set back in between: a number that went to a later process looks the same.)
     */
    listed: () => listed && table.has(pid) && (format.agent !== deepseek || table.get(pid)! <= world.now() + 1000),
    open(named: boolean) {
      table.set(++pid, world.now());
      listed = named;
      if (named && format.agent === grok) writeFileSync(registry, JSON.stringify([{ session_id: id, pid, cwd: root, opened_at: iso(world.shows() + 100) }]));
      speak();
    },
    die(tidy: boolean) {
      speak();
      table.delete(pid);
      if (tidy) writeFileSync(registry, "[]");
      if (tidy && listed && format.agent === deepseek) writeFileSync(checkIn, JSON.stringify({ ended: world.now() }));
    },
    /** What an engine that starts now makes of it: the integrations' own evidence. */
    evidence() {
      const evidence = new ProcessEvidence({
        isAlive: (n) => table.has(n),
        lookUp: async (pids) =>
          new Map(pids.map((n) => [n, table.has(n) ? { start: String((BigInt(table.get(n)!) + 11_644_473_600_000n) * 10_000n), path: null } : null])),
      });
      const view = () => ({ live: new Map(table.has(pid) ? [[id, { pid, status: running() ? "running" : "idle" }]] : []), unavailable: new Map() });
      const says = {
        claude: claudeTurnEvidence(view as any),
        codex: codexIntegration(db, { threadOpen: () => table.has(pid) } as any).turnEvidence!,
        grok: grokTurnEvidence(dirname(registry), log, evidence, world.now, world.ticks),
        deepseek: deepseekTurnEvidence(channel, log, evidence, world.now, world.ticks),
      }[format.agent.id as "claude" | "codex" | "grok" | "deepseek"];
      return (_session: string, turnAt: number, readAt?: number) => says(id, turnAt, readAt);
    },
  };
}

/**
 * Lives one history, and holds what is recorded against it. Returns how many turns it had, and of those that ended how
 * many the log can't tell it of. `lost`: how many a line that nobody could read touched, which are in neither number.
 */
async function live(db: ReturnType<typeof openDb>, name: string, r: Random, kind: string, features: Set<Feature>, tell: (what: string) => void) {
  world = new World();
  taking.length = 0;
  taken.clear();
  const id = idOf(name);
  const home = r.pick(FOLDERS);
  const format = formats(id, home)[kind];
  const key = `${format.agent.id}:${id}`;
  const named = format.names !== "none";
  const has = (f: Feature, chance: number) => features.has(f) && r.chance(chance);

  // The agent's side: its turns, and the lines of its log.
  const turns: Turn[] = [];
  const log: Line[] = [];
  /** Ends still to be written: their turns are over, and the next one has begun or will have. */
  const owed: Array<{ turn: Turn; stamp: number }> = [];
  /** The rest of a line half written. */
  let rest: Buffer | "" = "";
  const running = () => turns.at(-1)?.ended === undefined && turns.length > 0;
  const client = clients(db, format, id, key, running);
  mkdirSync(dirname(format.path), { recursive: true });
  const head = format.head.map(lineOf).join("");
  writeFileSync(format.path, head);
  /** How long each file is up to its last whole line, in bytes. */
  const whole = new Map([[format.path, Buffer.byteLength(head)]]);
  /** Writes a line's text, or with `then` its beginning, with that still to come. */
  const write = (text: string | Buffer, then: Buffer | "" = "") => {
    const file = !moved ? format.path : moved.away ? away : format.copy;
    appendFileSync(file, text);
    rest = then;
    if (!then) whole.set(file, whole.get(file)! + Buffer.byteLength(log.at(-1)!.text));
  };
  /**
   * The session goes on in a copy of its log, and leaves the log it had as it is. `away`: the copy isn't where logs are
   * looked for yet. `failing`: it can't be read yet.
   */
  let moved: { away: boolean; failing: boolean; readIn?: number } | undefined;
  const away = `${format.copy}.away`;
  const move = () => {
    moved = { away: r.chance(0.35), failing: r.chance(0.6) };
    mkdirSync(dirname(format.copy), { recursive: true });
    rmSync(format.copy, { force: true });
    const file = moved.away ? away : format.copy;
    writeFileSync(file, readFileSync(format.path));
    whole.set(file, whole.get(format.path)!);
    if (moved.failing)
      db.exec(`CREATE TRIGGER fails BEFORE UPDATE OF offset ON files WHEN NEW.path = '${format.copy}' BEGIN SELECT RAISE(ABORT, 'fails'); END`);
    copied = true;
    tell(`${world.r}: the session goes on in a copy of its log${moved.away ? " that isn't found" : ""}${moved.failing ? " that can't be read" : ""}`);
  };
  /** The copy is found, or can be read, from now on. */
  const settle = () => {
    if (moved?.away) {
      moved.away = false;
      renameSync(away, format.copy);
      whole.set(format.copy, whole.get(away)!);
      tell(`${world.r}: that copy appears`);
    } else if (moved?.failing) {
      moved.failing = false;
      db.exec("DROP TRIGGER fails");
      tell(`${world.r}: that copy can be read`);
    }
  };
  /** The turns that were called interrupted while their end or the next start stood in a copy that wasn't found yet. */
  const early = new Map<Turn, Line>();

  // The engine's side. It can be down.
  let run: { n: number; tracker?: InstanceType<typeof TurnChanges>; pass: () => Promise<unknown[]>; read: () => void } | undefined;
  /** Until the upgrade: the engine that runs has no turn records. */
  let old = features.has("upgrade");
  /** How long the log was at the upgrade, if the engine before it had not read it to its end. */
  let stuck: number | undefined;
  let runs = 0;
  /** What is dated before this was history when the first engine started. */
  let history = 0;
  let reads = 0;
  let copied = false;
  /** The engine before the upgrade stopped inside a line of the copy. */
  let copyUnread = false;
  const up = () => {
    const there = () => [format.path, format.copy, ...(format.beside ? [format.beside] : [])].filter((path) => existsSync(path));
    const engine = new Engine(db, [{ ...format.agent, discover: there }], CHUNK);
    const since = world.now();
    const read = () => {
      engine.discover();
      engine.poll();
    };
    tell(`${world.r}: ${old ? "an engine from before the upgrade" : `engine ${runs + 1}`} starts, at ${since - T}`);
    if (old) {
      run = { n: 0, pass: async () => [], read };
      return;
    }
    const records = new TurnRecords(db, { since, now: world.now, ticks: world.ticks, evidence: client.evidence(), chunk: CHUNK });
    const tracker = new TurnChanges(db, engine, join(root, "data"), since, world.now, world.ticks);
    const pass = followTurns(engine, records, tracker);
    // The upkeep, as main.ts has it: the file changes' at the start, the records' after the first reading, and both daily.
    let tidied: number | undefined;
    tidyLedger(db, since);
    run = {
      n: ++runs,
      tracker,
      pass,
      read() {
        if (tidied !== undefined && world.r - tidied >= DAY) tidyLedger(db, world.now());
        read();
        if (tidied !== undefined && world.r - tidied < DAY) return;
        tidyTurns(db, world.now());
        tidied = world.r;
      },
    };
    if (runs === 1) history = since - T - 30_000;
  };
  /**
   * The files of these that are there: by the size and time they were read at, whether all their whole lines were read, whether
   * one was never read, and whether it is known of each that it is the session's own.
   */
  const heard = (paths: Array<string | undefined>) => {
    const read = db.prepare("SELECT offset, size, mtime, state FROM files WHERE path = ?");
    const noted = db.prepare("SELECT 1 FROM session_files WHERE path = ? AND own = 1");
    const files = paths.flatMap((path) =>
      path !== undefined && existsSync(path)
        ? [{ path, ...(read.get(path) as { offset: number; size: number; mtime: number; state: string }), noted: noted.get(path) !== undefined }]
        : [],
    );
    return {
      as: files.map((f) => `${f.path} ${f.size} ${f.mtime}`).join(),
      // (One that can't be read isn't known to be as it was.)
      all: files.every((f) => f.size && heardTo(f) >= whole.get(f.path)! && !(moved?.failing && f.path === format.copy)),
      never: files.some((f) => !f.mtime),
      noted: files.every((f) => f.noted),
    };
  };
  /** Every time that readThrough has given. */
  const through = new Set<number>();
  /** The times of the reads that reached the end of the session's own log, whatever a sub-agent's held then. */
  const own = new Set<number>();
  /** Up to when nothing is known of what the log said of its turns. */
  const before = () =>
    ((db.prepare("SELECT MAX(before_at) AS at FROM session_files WHERE session = ?").get(key) as { at: number | null }).at ?? Number.NEGATIVE_INFINITY) - T;
  const waiting = () => (db.prepare("SELECT COUNT(*) AS n FROM turn_marks WHERE waiting = 1").get() as { n: number }).n;
  const rows = () => db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY id").all(key) as any[];
  const measurements = () => db.prepare("SELECT id, turn_at, end_at, note, files FROM turn_changes WHERE session = ? ORDER BY id").all(key) as any[];
  /** The turns the log tells of, in its order, as far as it was read. */
  const told = () => (old ? [] : turns.filter((t) => t.start?.readIn !== undefined));
  /** The turn of each record: one record per turn the log tells of, in the order they began, but those let go by now. */
  const recorded = () => {
    const those = told();
    // (The engine before the upgrade passed over a start that was too long for it. A copy of the log that nobody had read
    // tells of it now: that turn was, and gets its record too, apart from the ones the log is read for. See Line.skipped.)
    const skipped = (x: any) => turns.find((t) => log.some((l) => l.skipped && l.phase === "start" && l.turn === t && l.stamp === x.started_at - T));
    for (const x of rows()) {
      const t = skipped(x);
      const which = `the turn at ${x.started_at - T}, of which only a copy tells`;
      if (t && x.ended === null) assert.equal(rows().findLast((x) => x.late === 0).id, x.id, `${which}, is open with another begun`);
      else if (t && x.ended !== "unknown") assert.equal(x.ended === "interrupted" ? "cut off" : x.ended, t.how, which);
    }
    const of = rows()
      .filter((x) => !skipped(x))
      .map((x) => {
        let t = those.shift();
        for (; t && t.start!.stamp !== x.started_at - T && letGo(t); t = those.shift());
        return { x, t: t! };
      });
    if (!waiting())
      assert.deepEqual(
        of.map(({ x }) => x.started_at - T),
        [...of.map(({ t }) => t?.start?.stamp), ...those.filter((t) => !letGo(t)).map((t) => t.start!.stamp)],
        "one record per turn the log tells of, in the order they began",
      );
    return of;
  };
  /**
   * Whether a turn's record may be gone: 30 days after its end. Its end is the one its log gives; without one that is
   * surely its, the turn may count as over from its start on, or as gone with its process.
   */
  const letGo = (t: Turn): boolean => {
    const ago = (stamp: number) => world.shows() - stamp > TURN_CHANGES_KEEP_MS - 7_200_000;
    if (!ago(t.start!.stamp!)) return false;
    // (By the time its start was read, the marks of times after it were gone: the clock had been set back.)
    if (t.start!.stamp! <= before()) return true;
    // (One that still runs is let go of only where nothing says that its process does.)
    if (!t.ended) return t.aged === true && format.leaves;
    if (t.aged || t.end?.readIn === undefined || t.end.stamp === undefined || !toldApart(log, t, format.names, before())) return true;
    // (It counts as over from the next one's start, where that stands before its end.)
    const next = log.slice(log.indexOf(t.start!), log.indexOf(t.end)).find((l) => l.phase === "start" && l.turn !== t && l.turn!.start === l);
    return ago(Math.min(t.end.stamp, next?.stamp ?? t.end.stamp));
  };

  /** Lets every snapshot under way be done, and what waits for them. */
  const calm = async () => {
    do {
      for (const { done } of taking.splice(0)) done();
      await new Promise((ok) => setImmediate(ok));
    } while (taking.length);
    await run?.tracker?.settled();
  };

  /** What the ledger says is so. Held after everything the engine does. */
  const holds = () => {
    const those = recorded();
    const changes = new Map(measurements().map((m) => [m.id, m]));
    const inWords = () => `${those.map(({ x }) => `${x.started_at - T} ${x.ended ?? "open"} ${x.ended_at && x.ended_at - T}`).join(", ")}`;
    for (const [n, { x, t }] of those.entries()) {
      const which = `the turn at ${t.start!.stamp} (${inWords()})`;
      assert.equal(x.started_at - T, t.start!.stamp, which);
      if (x.ended === null) assert.equal(n, those.length - 1, `${which} is open with another begun`);
      else {
        assert.ok(t.ended, `${which} still runs, and is said to be over`);
        if (x.ended === "finished") assert.equal(t.how, "finished", which);
        const next = log.find((l, n) => l.phase && l.moved && l.readIn === undefined && n > log.indexOf(t.start!));
        if (x.ended === "interrupted" && moved?.away && next && !early.has(t)) early.set(t, next);
        // (Nobody could know. Once that line is read, the record says so, or will when it can be written.)
        if (x.ended === "interrupted" && !(early.has(t) && (early.get(t)!.readIn === undefined || waiting()))) assert.equal(t.how, "cut off", which);
        const at = x.ended_at - T;
        if (x.end_timed && x.closed_by === "log") assert.equal(at, t.end?.stamp, `${which}: the time its log gives`);
        else assert.ok(world.showed(at, t.ended.r) || at === t.start!.stamp, `${which} had not ended by ${at}`);
      }
      if (x.changes === "recorded" && x.ended_at >= world.now() - TURN_CHANGES_KEEP_MS) {
        const row = changes.get(x.changes_id);
        assert.deepEqual([row?.turn_at, row?.end_at], [x.started_at, x.ended_at], `${which}: its row`);
        const [[first, last], [again] = []] = JSON.parse(row.files).map((f: any) => f.path.split(" ")) as string[][];
        const [from, to] = [taken.get(first!)!, taken.get(last!)!];
        // One that was over before its folder was read is measured together with the turn right before it: from where that
        // one's measurement begins, and by itself from where that ends.
        if (row.note === TOGETHER_NOTE) {
          // (That one's row can be gone by now, or couldn't be written.)
          const before = changes.get(those[n - 1]?.x.changes_id);
          if (before || !(features.has("weeks") || features.has("unwritable")))
            assert.equal(before && JSON.parse(before.files)[0].path, `${first} ${again}`, `${which}: measured together with the one before it`);
          assert.ok(from.at.order < t.began.order, `${which}: nothing it changed is missing`);
          together++;
        } else assert.ok(from.at.order > t.began.order, `${which}: its first snapshot was taken once it had begun`);
        // (Where the session had gone on in a file that nobody had found, all that could be read said that it still ran.
        // What was measured by then stays with its record, whatever its ending becomes once that file is found.)
        if (!early.has(t)) assert.ok(from.at.order < t.ended!.order, `${which}: its first snapshot was taken while it ran`);
        assert.ok(to.at.order > t.ended!.order, `${which}: its last snapshot was taken once it was over`);
      }
    }
    const measured = [...changes.values()].map((m) => {
      // (From its start, or from a later part of its prompt where the engine started between the two, or, with the clock
      // set back, where only the later one is dated late enough not to be taken for history.)
      const at = (l: Line) => l.phase === "start" && l.stamp === m.turn_at - T;
      const t =
        told().find((t) => at(t.start!)) ??
        turns.find(
          (t) => (runs > 1 || features.has("upgrade") || t.start!.stamp! < history) && log.some((l) => l.turn === t && l.readIn !== undefined && at(l)),
        );
      assert.ok(t, `a measurement at ${m.turn_at - T}, where no turn began`);
      for (const shot of JSON.parse(m.files)[0].path.split(" ")) assert.equal(taken.get(shot)!.cwd, t.cwd, `the folder of the turn at ${t.start?.stamp}`);
      return t;
    });
    assert.equal(new Set(measured).size, measured.length, "one measurement per turn");
  };

  /** The lines that stand in the log by now have been read. */
  const takenIn = () => {
    if (moved && !moved.away && !moved.failing) moved.readIn ??= reads;
    // (The engine before the upgrade can have stopped short of the log's end, and a log that doesn't change isn't read.)
    if (stuck === statSync(format.path).size) return;
    for (const line of log)
      if (line.readIn === undefined && !(line.moved && (moved!.away || moved!.failing))) {
        line.readIn = reads;
        if (line === line.turn?.start) Object.assign(line.turn, { run: run!.n, ...(rest && { cut: true }) });
      }
  };
  /** A read, with what goes wrong in it, and what it reads through. */
  const read = async () => {
    if (!run) return;
    world.wait(r.int(1, 5));
    client.speak();
    if (old) {
      run.read();
      tell(`${world.r}: a read, at ${world.shows()}`);
      return;
    }
    const last = { through: readThrough(db, key), logs: heard([format.path, format.copy]).as };
    // (A copy that appears since the upgrade is read from its beginning.)
    const unread = copyUnread || log.some((l) => l.unread && (!l.old || copied));
    const attempt = (how: string) => {
      run!.read();
      tell(`${world.r}: a read${how}, at ${world.shows()}`);
      const now = readThrough(db, key);
      const logs = heard([format.path, format.copy]);
      if (logs.all && !waiting() && logs.as !== last.logs) own.add(world.now());
      // A sub-agent's log holds it back, and never moves it. (Once that one is read, what it held back is given.)
      const others = !besideUnread && heard([format.beside]).all;
      const all = logs.all && !waiting() && others;
      // Of one that was never read, nobody knows what it holds. (Nor of one that held such a line from its beginning.)
      const { never } = heard([format.path, format.copy, format.beside]);
      if (never) assert.equal(now, null, "a log of the session was never read");
      if (now === null) assert.ok(never || besideUnread || (unread && copied) || last.through === null, "it was known, and nothing speaks against it");
      // (A copy with such a line that is gone again gives back the time that was known before it.)
      else if (now !== last.through && !through.has(now)) assert.ok(others && (!unread || copied) && own.has(now), "the time of a read of the log to its end");
      // (Of a log that the ledger from before the upgrade doesn't name, a line read whole since then says whose it is.)
      if (all && !unread && logs.as !== last.logs && whole.get(format.path) && (logs.noted || !features.has("upgrade")))
        assert.equal(now, world.now(), "read through");
      if (now !== null) through.add(now);
      Object.assign(last, { through: now, logs: logs.as });
    };
    if (has("undone", 0.4)) {
      const how = r.pick(["at a mark", "at the end"] as const);
      db.exec(UNDO[how]);
      attempt(` undone ${how}`);
      await calm();
      db.exec(REDO);
      world.wait(7);
    }
    const unwritable = has("unwritable", 0.3);
    if (unwritable) db.exec(UNWRITABLE);
    attempt(unwritable ? " that can write no record" : "");
    // (Nor can it be written that a turn was measured, if that is known only now.)
    if (unwritable) for (const x of rows()) if (x.changes === "pending") for (const t of told()) if (t.start!.stamp === x.started_at - T) t.unlinked = true;
    if (unwritable)
      for (const t of turns)
        if (t === turns.at(-1) || t.start?.readIn === undefined || !rows().some((x) => x.ended && x.started_at - T === t.start!.stamp)) t.unlinked = true;
    reads++;
    // (With an undone read before it, or alone: by now the log's lines are taken in. The last one may be half there.)
    takenIn();
    if (!has("slow snapshots", 0.6)) await calm();
    if (unwritable) db.exec(WRITABLE);
    holds();
  };
  /** The engine looks at the open turns, once or twice. */
  const look = async (times = r.int(1, 2)) => {
    if (!run || old) return;
    for (let n = 0; n < times; n++) {
      world.wait(1);
      client.speak();
      const before = turns.at(-1);
      const shot = taking.length === 0;
      for (const t of told()) if (t.start!.stamp! < world.shows() - TURN_CHANGES_KEEP_MS && !t.end?.readIn) t.aged = true;
      const waited = waiting() > 0;
      await run.pass();
      // (Marks that waited may have been written now: with that, the log is known to be read.)
      if (waited && !waiting() && heard([format.path, format.copy]).all) own.add(world.now());
      through.add(readThrough(db, key) ?? 0);
      tell(`${world.r}: a pass`);
      // It saw the turn's process where that is listed, with the log read.
      if (before && running() && before.start?.readIn !== undefined && (format.leaves ? client.listed() : client.alive()) && log.every((l) => l.readIn))
        before.seen = { run: run.n, measured: shot && before.run === run.n && !before.unlinked };
    }
    if (!has("slow snapshots", 0.6)) await calm();
    holds();
    for (const x of rows()) if (x.changes === "pending" && !taking.length) assert.equal(x.ended, null, "no pending record outlives its turn");
  };
  const down = async () => {
    if (!run) return;
    // What it was measuring is lost, and what it knew. (A git process of its own isn't waited for.)
    await calm();
    tell(`${world.r}: engine ${run.n} stops`);
    for (const t of turns) if (t.run === run.n && t === turns.at(-1)) t.left = true;
    run = undefined;
  };

  /** The engine is stopped, and one that has turn records starts on the ledger it leaves. */
  const upgrade = async () => {
    await down();
    // What it leaves in the ledger is what main's engine does: nothing of what is listened to for the turn records.
    for (const f of db.prepare("SELECT path, state FROM files").all() as Array<{ path: string; state: string }>) {
      const { "engine:turns": _, began: __, ...state } = JSON.parse(f.state);
      db.prepare("UPDATE files SET state = ? WHERE path = ?").run(JSON.stringify(state), f.path);
    }
    db.exec("DELETE FROM session_files");
    noteFilesRead(db); // (the last step of migration 39)
    const { offset, size } = (db.prepare("SELECT offset, size FROM files WHERE path = ?").get(format.path) ?? { offset: 0, size: 0 }) as Record<string, number>;
    let at = Buffer.byteLength(head);
    const ends = new Set([0, at]);
    for (const line of log) {
      const from = at;
      at += Buffer.byteLength(line.text);
      ends.add(at);
      if (Buffer.byteLength(line.text) > CHUNK && from < offset) line.skipped = true;
      if (at <= offset) Object.assign(line, { old: true, readIn: 0 });
      else if (from < offset) line.unread = true; // it stopped inside this one
    }
    if (offset < at) stuck = size;
    const copy = db.prepare("SELECT offset FROM files WHERE path = ?").get(format.copy) as { offset: number } | undefined;
    copyUnread = copy !== undefined && !ends.has(copy.offset);
    // (Nor does anybody know of a line in the sub-agent's log that the engine before the upgrade passed over, and read on.)
    const beside = format.beside && (db.prepare("SELECT offset FROM files WHERE path = ?").get(format.beside) as { offset: number } | undefined)?.offset;
    if (besideLines.some((l) => l.to === beside) && besideLines.every((l) => !l.lost || l.to <= Number(beside))) besideUnread = false;
    old = false;
    for (const t of turns) {
      t.start = log.find((l, n) => l.turn === t && begins(l) && !(format.names === "id" && log.slice(0, n).some((e) => e === t.end && !e.old && !e.unread)));
      if (t.end?.unread) t.end = undefined;
    }
    tell(`${world.r}: the upgrade, with the log read to ${offset}, and up to ${before()}`);
    up();
  };
  /** Whether a line begins a turn for the engine: one that can be read, and isn't from a time of which nothing is known. */
  const begins = (l: Line) => l.phase === "start" && !l.unread && !l.old && l.stamp! > before();

  /** A line that nobody can read stands in the sub-agent's log. */
  let besideUnread = false;
  let besideRest = "";
  /** Where each whole line of it ends, and whether that one is such a line. */
  const besideLines: Array<{ to: number; lost: boolean }> = [];
  /** A sub-agent works beside the session's own turn. Its lines look like the session's, and none is of its turns. */
  const beside = () => {
    const file = format.beside!;
    mkdirSync(dirname(file), { recursive: true });
    const lost = has("unreadable lines", 0.2);
    const what = r.pick(["start", "end", "other"] as const);
    const line = { ...(what === "other" ? format.other(world.shows(), home) : format[what](world.shows(), "", home)), isSidechain: true, agentId: "a" };
    const text = lineOf(lost ? unreadable(line) : line);
    const cut = !lost && r.chance(0.3) ? r.int(1, 40) : 0;
    appendFileSync(file, besideRest);
    if (besideRest) besideLines.push({ to: statSync(file).size, lost: false });
    if (cut) whole.set(file, statSync(file).size);
    besideRest = cut ? text.slice(-cut) : "";
    appendFileSync(file, cut ? text.slice(0, -cut) : text);
    if (!cut) whole.set(file, statSync(file).size);
    if (!cut) besideLines.push({ to: statSync(file).size, lost });
    besideUnread ||= lost;
    tell(`${world.r}: ${lost ? "an unreadable" : cut ? "a half" : "a"} line in the sub-agent's log`);
  };

  /** Writes a line: whole, or its beginning first. */
  const put = async (line: Line) => {
    log.push(line);
    tell(`${world.r}: ${line.what}`);
    if (!line.unread && has("split", 0.3)) {
      const text = Buffer.from(line.text);
      const cut = r.int(1, text.length - 2);
      write(text.subarray(0, cut), text.subarray(cut));
      // Whatever is read now, the line is not in it.
      log.pop();
      await read();
      if (r.chance(0.3)) await look();
      world.wait(r.int(0, 3));
      log.push(line);
      write(rest);
    } else write(line.text);
  };
  const say = async (what: "start" | "end" | "other", turn: Turn, { unread = false, stamp = world.shows() } = {}) => {
    // (No two marks of one kind and name have one time, unless they are one mark: nothing could tell them apart.)
    while (what !== "other" && log.some((l) => l.phase === what && l.name === (named ? turn.name : undefined) && l.stamp === stamp)) {
      if (stamp === world.shows()) world.wait(1);
      stamp++;
    }
    const line = what === "other" ? format.other(stamp, turn.cwd) : format[what](stamp, turn.name, turn.cwd);
    const untimed = what === "end" && !unread && has("untimed", 0.6);
    if (untimed) {
      for (const time of ["timestamp", "time"]) delete line[time];
      if (line.params) delete line.params._meta;
    }
    const size = unread ? "unreadable " : has("long lines", 0.25) ? "long " : "";
    const said: Line = {
      ...(moved && { moved: true }),
      what: `${size}${what}${what !== "other" && named ? ` ${turn.name}` : ""}, dated ${untimed ? "?" : stamp}${format.folders ? `, in ${basename(turn.cwd)}` : ""}`,
      text: lineOf(unread ? unreadable(line) : size ? long(r, line) : line),
      turn,
      ...(what !== "other" && { phase: what }),
      ...(what !== "other" && named && { name: turn.name }),
      ...(!untimed && { stamp }),
      ...(unread && { unread: true }),
    };
    if (what === "start" && begins(said)) turn.start ??= said;
    if (what === "end" && !unread) turn.end ??= said;
    await put(said);
  };

  /** What can happen at any moment. `quiet`: not a line of another turn's, nor the clock. */
  const meanwhile = async () => {
    // (Codex's reader takes what is dated before the session, and stands before its first turn, for another session's.)
    if (has("clock", 0.35) && log.some((l) => l.phase === "start" && !l.unread) && !(taking.length && world.lastSet > taking[0].asked.r)) {
      const by = r.pick([-1, -1, 1]) * r.pick([r.int(1, 900), r.int(1000, 9000), r.int(10_000, 120_000), 3_600_000]);
      world.set(by);
      tell(`${world.r}: the clock is set by ${by}, to ${world.shows()}`);
    }
    if (old && r.chance(0.3)) await upgrade();
    if (format.beside && has("sub-agents", 0.5)) beside();
    if (has("weeks", 0.2) && !taking.length) {
      world.wait(r.pick([1, 15, 29, 31]) * DAY + r.int(0, 60_000));
      tell(`${world.r}: weeks have passed`);
    }
    // (One the engine before the upgrade skipped is new to this one, whatever it is.)
    const earlier = log.filter((l) => l.phase && !l.unread && !l.skipped && !(old && Buffer.byteLength(l.text) > CHUNK));
    if (earlier.length && has("repeats", 0.35)) {
      const { what, old: _, ...line } = r.pick(earlier);
      await put({ ...line, what: `${what}, again`, again: true, readIn: undefined, ...(moved && { moved: true }) });
    }
    if (owed.length && r.chance(0.6)) {
      const { turn, stamp } = owed.shift()!;
      // With no name it has its own time, and only where that is before the last turn's start: else all that the log
      // says is that it is that turn's. (No client without names is known to write an end late at all.)
      if (named) await say("end", turn, { stamp: r.chance(0.6) ? world.shows() : stamp });
      else if (stamp < (turns.findLast((t) => t.start)?.start?.stamp ?? stamp)) await say("end", turn, { stamp });
    }
    if (turns.length && has("unreadable lines", 0.15)) await say("other", turns.at(-1)!, { unread: true });
    if (run && has("downtime", 0.15)) await down();
    else if (!run && r.chance(0.4)) up();
    if (has("restarts", 0.2)) {
      await down();
      up();
    }
    // (What the engine before the upgrade skipped, a copy would only now give to be read, after what came after it.)
    if (features.has("moves") && !old && log.length && !log.some((l) => l.skipped) && stuck !== statSync(format.path).size) {
      if (!moved && r.chance(0.4)) move();
      else if (moved && r.chance(0.4)) settle();
      // Something is still written to the log it left, with a time ahead of what is in the other.
      if (moved && r.chance(0.3)) {
        const stray = lineOf(format.other(world.shows() + r.int(1000, 60_000), home));
        appendFileSync(format.path, stray);
        whole.set(format.path, whole.get(format.path)! + Buffer.byteLength(stray));
        tell(`${world.r}: a line in the log it left`);
      }
    }
    if (features.has("copies") && !moved && r.chance(0.25) && log.length && !log.some((l) => l.skipped)) {
      if (existsSync(format.copy)) rmSync(format.copy);
      else {
        mkdirSync(dirname(format.copy), { recursive: true });
        writeFileSync(format.copy, readFileSync(format.path));
        whole.set(format.copy, whole.get(format.path)!);
        copied = true;
        stuck = undefined;
      }
      tell(`${world.r}: a copy of the log ${existsSync(format.copy) ? "appears" : "is gone"}`);
      await read();
    }
    if (r.chance(0.6)) await read();
    if (r.chance(0.3)) await look();
    if (taking.length && r.chance(0.5)) {
      await calm();
      holds();
    }
  };

  up();
  let number = 0;
  const count = r.int(2, 5);
  for (let n = 0; n < count; n++) {
    if (!client.alive()) client.open(!(format.leaves && has("processes", 0.4)));
    world.wait(r.int(300, 500));
    const last = turns.at(-1);
    // One that ended in a way nobody writes down is over by now.
    if (last && !last.ended) Object.assign(last, { ended: world.moment(), how: "silent" });
    // The Harness counts its turns up, and starts again lower when a session is taken back to an earlier one.
    // (Not to a number whose turn's end is still to be written: it would be the new turn's.)
    const free = (n: number) => !owed.some((o) => o.turn.name === String(n));
    const reuse = number > 0 && r.chance(0.3) ? r.int(1, number) : number + 1;
    number = free(reuse) ? reuse : number + 1;
    while (!free(number)) number++;
    const turnName = format.names === "number" ? String(number) : `turn-${n}`;
    // Where its name doesn't say that a prompt is another turn's, it comes two seconds from the last one's, by the
    // clock, if that one's end isn't known: nearer it is a part of the same prompt.
    const near = turns.findLast((t) => t.start);
    const parts = log.filter((l) => l.phase === "start" && l.turn === near && (!named || l.name === turnName));
    while (parts.some((l) => Math.abs(world.shows() - l.stamp!) < 2100)) world.wait(700);
    const turn: Turn = { name: turnName, cwd: format.folders ? r.pick(FOLDERS) : home, began: world.moment(), opened: client.opened() };
    turns.push(turn);
    await say("start", turn, { unread: has("unreadable lines", 0.12) });
    if (turn.start && format.names !== "id" && r.chance(0.25)) {
      world.wait(r.int(1, 1400));
      await say("start", turn); // the prompt in several parts
    }
    const final = n === count - 1;
    // The next one begins at once, or within two seconds: only the names tell the two apart.
    if (named && !final && r.chance(0.12)) {
      world.wait(r.pick([0, r.int(1, 1500)]) - 0);
      if (r.chance(0.5)) await read();
      continue;
    }
    for (let k = r.int(1, 3); k > 0; k--) {
      await meanwhile();
      world.wait(r.int(100, 4000));
      if (r.chance(0.4)) await say("other", turn);
    }
    if (has("deaths", 0.4)) {
      // The agent dies here: what it did is in the log, and that it died is not.
      if (r.chance(features.has("processes") ? 0.5 : 0.9)) {
        await read();
        await look(1);
      }
      Object.assign(turn, { ended: world.moment(), how: "cut off" });
      tell(`${world.r}: its process dies`);
      client.die(has("processes", 0.4));
      owed.length = 0;
      await read();
      world.wait(20_000);
      await look(1);
      world.wait(1000);
      await look(1);
      if (r.chance(0.5)) await meanwhile();
      world.wait(r.int(1000, 20_000));
      continue;
    }
    const how = r.pick(["ends", "ends", "ends", "nothing", ...(features.has("late ends") ? (["late", "late", "late"] as const) : [])] as const);
    if (how === "ends" || (how === "late" && final)) {
      Object.assign(turn, { ended: world.moment(), how: "finished" });
      await say("end", turn, { unread: has("unreadable lines", 0.2) });
      if (moved && r.chance(0.6)) {
        tell(`${world.r}: its client is closed`);
        client.die(has("processes", 0.4));
        for (const ms of [0, 20_000, 1000]) {
          world.wait(ms);
          await (ms ? look(1) : read());
        }
      }
    } else if (how === "late") {
      Object.assign(turn, { ended: world.moment(), how: "finished" });
      owed.push({ turn, stamp: world.shows() });
    } else if (!final) Object.assign(turn, { ended: world.moment(), how: "silent" });
    world.wait(r.pick([0, 1, r.int(2, 60_000)]));
    if (r.chance(0.5)) await meanwhile();
  }

  // Everything is read, what couldn't be written is written now, and every snapshot is done.
  if (old) await upgrade();
  if (!run) up();
  await calm();
  while (moved?.away || moved?.failing) settle();
  run!.read();
  reads++;
  takenIn();
  world.wait(20_000);
  await look(1);
  await calm();
  await look(1);
  await calm();
  holds();
  assert.equal(waiting(), 0);

  // And where the log tells it, it is said.
  const had = { turns: turns.length, finished: 0, unsure: 0, lost: 0 };
  const readable = log.filter((l) => !l.unread);
  const those = recorded();
  for (const [n, { x, t }] of those.entries()) {
    const which = `the turn at ${t.start!.stamp}`;
    const lost = t.how === "finished" && touched(log, t, format.names);
    const tells = t.end !== undefined && toldApart(readable, t, format.names, before());
    const sure = t.how === "finished" && !lost && tells;
    // The last turn stays open where the log hasn't even got an end that must be of it or of a turn after it.
    const still = n === those.length - 1 && !(tells && !(t.end!.stamp! < t.start!.stamp!));
    if (lost && !(still && x.ended === null)) assert.equal(x.ended, "unknown", `${which}: nobody could read how it ended`);
    if (sure) assert.equal(x.ended, "finished", `${which}: its log says how it ended`);
    if (n < those.length - 1) assert.notEqual(x.ended, null, `${which}: another has begun`);
    const gone =
      t.how === "cut off" &&
      plainlyOpen(log, t, format.names, world.sets > 0 || copied || besideUnread, before()) &&
      !t.unlinked &&
      // (One that began before its process did, by a clock set back in between, looks like an earlier process's.)
      (!format.leaves || (t.seen !== undefined && t.seen.run === t.run && t.start!.stamp! >= t.opened)) &&
      !t.left;
    // (Where the engine before the upgrade stopped inside a line of the copy, nobody knows what that line said. And of a
    // sub-agent's log that has no line but one that nobody could read, nobody knows that it isn't the session's own.)
    const unknown = copyUnread || (besideUnread && besideLines.every((l) => l.lost));
    if (gone && n === those.length - 1 && !(unknown && x.ended === "unknown"))
      assert.equal(x.ended, "interrupted", `${which}: it was cut off, and that could be known`);
    if (lost) had.lost++;
    else if (t.how === "finished") {
      had.finished++;
      if (!sure) had.unsure++;
    }
    // Its files were measured: from a snapshot known to be of a time it ran.
    const row = measurements().find((m) => m.turn_at - T === t.start!.stamp && m.end_at - T === t.end?.stamp);
    if (sure && row && !t.unlinked && x.end_timed) {
      const [from] = JSON.parse(row.files)[0].path.split(" ");
      const shot = taken.get(from)!;
      // The latest the clock can have shown by then, to one who doesn't know when it was set back meanwhile.
      const latest = Math.max(world.latest(shot.asked.r, shot.at.r), world.latest(shot.asked.r, shot.asked.r) + shot.at.r - shot.asked.r);
      // (A line between its two that nobody could read may have begun another turn, and its own end have come late, with
      // the time it was written: then it isn't known until when it ran.)
      const unread = log.slice(log.indexOf(t.start!), log.indexOf(t.end!)).some((l) => l.unread);
      // (And an end that stood in the copy the session went on in when that was first read may have stood there for long.
      // Only the clock would say when it was written, and that can have been set back since.)
      const late = t.end!.moved === true && t.end!.readIn! <= moved!.readIn!;
      if (!t.cut && !unread && !late && shot.at.order < t.ended!.order && t.end!.stamp! > latest)
        assert.equal(x.changes, "recorded", `${which}: it was measured`);
    }
    if (x.changes === "pending") assert.equal(x.ended, null, `${which}: no record waits for a measurement that is over`);
  }
  return { ...had, unread: readable.length < log.length, format, key, text: readFileSync(existsSync(format.copy) ? format.copy : format.path) };
}

/**
 * What is recorded of a session from these files alone, each read whole, or with `r` in as many reads as that says: cut
 * after any of its lines.
 */
function reread(db: ReturnType<typeof openDb>, format: Format, key: string, files: Array<[path: string, text: Buffer]>, now: number, r?: Random) {
  for (const [path] of files) {
    rmSync(path, { force: true });
    mkdirSync(dirname(path), { recursive: true });
  }
  const engine = new Engine(db, [{ ...format.agent, discover: () => files.map(([path]) => path).filter((path) => existsSync(path)) }], CHUNK);
  const records = new TurnRecords(db, { since: T, now: () => now, ticks: () => 0, evidence: () => "unknown", chunk: CHUNK });
  followTurns(engine, records, { onTurn() {}, end() {} });
  const claim = db.prepare(
    `INSERT INTO work_claims (id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
     VALUES (?1, ?1, 'p', ?2, 'x', '{}', 'corroborated', 'owner-approved', 'active', 'in_progress', ?3, ?3)`,
  );
  for (let n = 0; n < 8; n++) claim.run(`c${n}`, key, T + Math.round(((now - T) * n) / 8));
  for (const [path, text] of files) {
    writeFileSync(path, "");
    for (let from = 0; from < text.length; ) {
      let to = text.length;
      if (r) for (to = text.indexOf(0x0a, from) + 1 || to; to < text.length && r.chance(0.6); ) to = text.indexOf(0x0a, to) + 1 || text.length;
      appendFileSync(path, text.subarray(from, to));
      engine.discover();
      engine.poll();
      from = to;
    }
  }
  const got = db
    .prepare(
      `SELECT started_at - ${T} AS start, turn_id, ended, ended_at - ${T} AS end, closed_by, end_timed, late,
         (SELECT group_concat(claim) FROM (SELECT claim FROM turn_record_claims WHERE turn = r.id ORDER BY claim)) AS claims
       FROM turn_records r WHERE session = ? ORDER BY started_at, turn_id`,
    )
    .all(key)
    .map((row) => JSON.stringify(row));
  empty(db);
  db.exec("DELETE FROM work_claims");
  return got;
}
/** The turns whose ending two readings both know, and say differently, and those that only one of the two has. */
function otherEndings(one: string[], two: string[]): string[] {
  const of = (rows: string[]) => new Map(rows.map((row) => JSON.parse(row)).map((r) => [`${r.start} ${r.turn_id}`, r.ended as string | null]));
  const [a, b] = [of(one), of(two)];
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((turn) => !a.has(turn) || !b.has(turn) || (a.get(turn) !== b.get(turn) && a.get(turn) !== "unknown" && b.get(turn) !== "unknown"))
    .map((turn) => `${turn}: ${a.has(turn) ? a.get(turn) : "no record"}, ${b.has(turn) ? b.get(turn) : "no record"}`);
}
/** Leaves nothing of one history for the next one to look at. */
const empty = (db: ReturnType<typeof openDb>) => {
  for (const table of ["files", "turn_records", "turn_marks", "turn_changes", "session_files", "events", "sessions"]) db.exec(`DELETE FROM ${table}`);
};

/** Every history: each agent's log with each thing by itself, then with several at once. */
function* names(): Generator<{ name: string; seed: number; kind: string; features: Set<Feature> }> {
  const seeded = (name: string, from: number) => [...name].reduce((sum, c) => Math.imul(sum, 31) + c.charCodeAt(0), from);
  const kinds = Object.keys(formats("x", FOLDERS[0]));
  const mixed = (seed: number, n: number) => {
    const r = random(seed + n);
    return new Set(FEATURES.filter(() => r.chance(0.4)));
  };
  for (const kind of kinds) {
    const history = (name: string, features: Set<Feature>) => ({ name, seed: seeded(name, SEED), kind, features });
    for (const f of [undefined, ...FEATURES]) for (let n = 0; n < 6; n++) yield history(`${kind}, ${f ?? "plain"} ${n}`, new Set(f ? [f] : []));
    for (let n = 0; n < 60; n++) yield history(`${kind}, mixed ${n}`, mixed(SEED, n));
  }
  // Found with other seeds. (Each under a name of its own: the session's files are named for it.)
  const found: Array<[kind: string, n: number, from: number]> = [
    // A mark that waited was recorded while a copy that holds it was read, and that undid the read.
    ["codex without turn ids", 57, 20261224],
    // A copy gives a start that is known already and waits: the copy couldn't be read for that.
    ["codex", 47, 8],
    // A mark that waited was taken for one read before, by the same mark that a copy gave while it waited.
    ["deepseek", 2, 6],
    // The copy that the session went on in was gone while the turn was called interrupted, and it held the next start.
    ["deepseek", 50, 13],
    // A turn's end came after a start that nobody could read: it says nothing of when the turn was over.
    ["codex", 56, 15],
    // The turn was over, and the next one begun, in a copy that nobody had found when the turn's files were measured.
    ["grok", 57, 5],
    ["claude", 1, 19],
    // A start that was too long for the engine before the upgrade stands in a copy that nobody had read.
    ["deepseek", 4, 3],
    // A turn's end was read in a copy that couldn't be found or read when the turn's files were first measured.
    ["deepseek", 15, 124],
    ["deepseek", 7, 126],
    ["codex", 2, 131],
    // The next start turned up in such a copy, and is dated from a time of which the marks aren't known.
    ["codex without turn ids", 21, 139],
    // The engine before the upgrade stopped inside a line of a copy that never changed again: no turn could be closed.
    ["codex without turn ids", 47, 139],
    // With the clock set back past the upgrade, a prompt from before it that was written again was measured again.
    ["claude", 21, 212],
    ["grok", 21, 220],
    // The only turn there was a record of had its start in a copy: the engine before the upgrade had passed it over.
    ["codex", 43, 212],
    // A copy that was to be looked into again couldn't be read, and was taken for one that never was.
    ["deepseek", 48, 222],
    // That a line couldn't be read was noted with a mark that has an old time, and was let go of with it.
    ["deepseek", 18, 233],
    // A line that nobody could read stood in a sub-agent's log: before the upgrade, and as all that the log had.
    ["claude", 28, 236],
    ["claude", 27, 237],
  ];
  for (const [kind, n, from] of found) {
    const name = `${kind}, mixed ${n}`;
    yield { name: `${name}, seed ${from}`, seed: seeded(name, from), kind, features: mixed(from, n) };
  }
}

test("what is recorded and measured of a session's turns is what happened, or says that it isn't known: over generated histories", async (context) => {
  stubSnapshots(context);
  // One ledger for them all, each a session of its own: to make one takes longer than to live through a history.
  let db = openDb(":memory:");
  const only = process.env.AC_TURN_RULES_ONLY;
  if (!only) for (const say of ["log", "error"] as const) context.mock.method(console, say, () => {});
  let lived = 0;
  let compared = 0;
  /** Of the histories of which every line can be read, and of the others. */
  const all = { read: { turns: 0, finished: 0, unsure: 0, lost: 0 }, unread: { turns: 0, finished: 0, unsure: 0, lost: 0 } };
  const failed: string[] = [];
  for (const { name, seed, kind, features } of names()) {
    if (only && name !== only) continue;
    try {
      const had = await live(db, name, random(seed), kind, features, only ? (what) => console.log(what) : () => {});
      lived++;
      for (const what of ["turns", "finished", "unsure", "lost"] as const) all[had.unread ? "unread" : "read"][what] += had[what];
      // Where every end is written in its place with its time, the log always tells, but of the turns that a line which
      // nobody could read touched. (And of one that a line of long ago, written again, may have ended.)
      const forgets = features.has("repeats") && (features.has("upgrade") || features.has("weeks"));
      if (!forgets && !(["clock", "late ends", "untimed"] as const).some((f) => features.has(f)))
        assert.equal(had.unsure, 0, "the log tells how each of its turns ended");
      empty(db);
      // And what is recorded of it depends on what its files say, never on how the reads of them were split: also where a
      // copy brings lines, in any place, that the log read before it hasn't.
      const { format, key, text } = had;
      const r = random(seed);
      const thinned = text
        .toString("latin1")
        .split(/(?<=\n)/)
        .filter((_, n) => n === 0 || r.chance(0.6));
      const files: Array<[string, Buffer]> = [
        [format.path, Buffer.from(thinned.join(""), "latin1")],
        [format.copy, text],
      ];
      const whole = reread(db, format, key, files, world.now());
      const parts = reread(db, format, key, files, world.now(), r);
      const what = "a log, and a copy that has more, read in parts";
      // (With the clock set back meanwhile, or lines that nobody could read, either can say `unknown`, but not another ending.)
      if (features.has("clock") || features.has("unreadable lines")) assert.deepEqual(otherEndings(whole, parts), [], what);
      else assert.deepEqual(parts, whole, what);
      compared++;
    } catch (error) {
      if (only) throw error;
      db = openDb(":memory:"); // whatever it left behind is no other history's
      failed.push(`${name} (${[...features].join(", ")}): ${(error as Error).message}`);
    }
  }
  assert.equal(
    failed.length,
    0,
    `${failed.length} of ${failed.length + lived} histories broke a rule. The first of them:\n\n${failed.slice(0, 5).join("\n\n")}`,
  );
  if (only) return;
  const { read, unread } = all;
  assert.ok(together > 0, "some turns were measured together with the one before them");
  assert.ok(lived >= 600 && read.turns + unread.turns >= 1500, `${lived} histories, ${read.turns + unread.turns} turns`);
  assert.equal(compared, lived, "each is read whole and in parts");
  context.diagnostic(`Compared ${compared} histories with seed ${SEED} and a ${CHUNK}-byte chunk.`);
  assert.equal(read.lost, 0);
  assert.ok(unread.lost >= 50, `${unread.lost} turns that a line nobody could read touched`);
  // Of the turns a line that nobody could read touched, it is known what is said: apart from them.
  const share = (which: string, of: { finished: number; unsure: number }) =>
    assert.ok(of.unsure < of.finished / 5, `${which}: of ${of.finished} turns that ended, the log can't tell it of ${of.unsure}`);
  share("with every line read", read);
  share("all", { finished: read.finished + unread.finished, unsure: read.unsure + unread.unsure });
});
