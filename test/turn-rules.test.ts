// The rules the turn records and the file-change tracker keep between them (src/turn-records.ts, at its top), held
// to over generated histories. Each history is a few turns of one session as they really happen, one thing after
// another: the agent writes its log as they do, and the engine reads it as main.ts runs it. What the records and the
// measurements say is held against what really happened and when (Turn, World), after every step of the engine's:
//
// - what they say is true: a turn said to be finished is finished, and one said to be interrupted was cut off; it
//   ended by the time given; and one whose files are said to be measured was running at its first snapshot;
// - where the log tells how a turn ended, that is what the record says. Only where it can't be told, for a reason
//   named here (toldApart), the record may say `unknown`, and nothing else that isn't so;
// - whether a turn is open, as the messenger and the session list ask it of the log itself, is answered alike.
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
// - a read undone at any point, at its start or at its last write;
// - a line too long to hold at any point, one that can still be read and one that can't;
// - the records not writable for a while, and the engine started again, at once or after whole turns.
//
// The word on the session's process is the integrations' own (turnEvidence), over a table of processes the test keeps.
//
// The seed is fixed: a failure names its history, and AC_TURN_RULES_ONLY=<name> runs that one alone, and tells it.
// AC_TURN_RULES_SEED=<number> makes other histories, to look for an order of events these don't have.
// Temporary ledgers and folders only. No agent is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { claude } = await import("../src/agents/claude.ts");
const { codex, codexTurnOpen } = await import("../src/agents/codex.ts");
const { grok, grokTurnOpen } = await import("../src/agents/grok.ts");
const { deepseek, deepseekTurnOpen } = await import("../src/agents/deepseek.ts");
const { TurnChanges } = await import("../src/turn-changes.ts");
const { WorkspaceSnapshots } = await import("../src/workspace-snapshots.ts");
const { TurnRecords, followTurns, readThrough } = await import("../src/turn-records.ts");
const { claudeTurnEvidence } = await import("../src/messaging/integrations/claude.ts");
const { codexIntegration } = await import("../src/messaging/integrations/codex.ts");
const { grokTurnEvidence } = await import("../src/messaging/integrations/grok.ts");
const { deepseekTurnEvidence } = await import("../src/messaging/integrations/deepseek.ts");
const { ClaudeChannel } = await import("../src/claude-channel.ts");
const { ProcessEvidence } = await import("../src/live.ts");

const T = Date.UTC(2026, 11, 20, 12);
const SEED = Number(process.env.AC_TURN_RULES_SEED ?? 20261223);
/** The engine's chunk here, so that a line too long for it is a small one. */
const CHUNK = 8192;
const FOLDERS = ["ws-a", "ws-b", "ws-c"].map((n) => join(root, n));
for (const dir of FOLDERS) mkdirSync(dir, { recursive: true });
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
  /** The read that took it in, by its number. */
  readIn?: number;
}
/** A turn as it really is. */
interface Turn {
  name: string;
  cwd: string;
  began: Moment;
  /** When it ended, and how: as its log says it, or cut off with its process, or in a way nobody writes down. */
  ended?: Moment;
  how?: "finished" | "cut off" | "silent";
  /** The line that tells of its start, if that can be read, and the one that tells of its end. */
  start?: Line;
  end?: Line;
  /** How often the clock had been set when it began. */
  sets: number;
  /** The next line was half written when its start was read. */
  cut?: true;
  /** The engine run that read its start, and whether it saw the turn's process running, and that after its first snapshot. */
  run?: number;
  seen?: { run: number; measured: boolean };
  /** Its record or its measurement met a ledger that couldn't be written: its record may name no row. */
  unlinked?: true;
  /** Its files can't be compared: an engine that measured it stopped before it ended. */
  left?: true;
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
  "unwritable",
  "restarts",
  "downtime",
] as const;
type Feature = (typeof FEATURES)[number];

const lineOf = (v: object) => JSON.stringify(v) + "\n";
/** Too long to hold, for one text in it: read with the text cut. With characters a cut could break, at its edge. */
const long = (r: Random, v: Record<string, any>) => ({ v: 1, ...v, note: "x".repeat(r.int(100, 135)) + '\\"\u00e9\u{1f600}\n'.repeat(CHUNK / 8) });
/** Too long to hold however it is cut: nothing in it is long, there is only too much of it. */
const unreadable = (v: Record<string, any>) => ({ ...v, rows: Array(CHUNK).fill(1) });

/** A session id made of the history's name: Codex and Grok only take ids of this form. */
const idOf = (name: string) => `0190aaaa-0000-7000-8000-${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;

// --- What the log can tell -----------------------------------------------------------------------------------------

/**
 * Whether a reader of the log can know that the turn's end line is its end, and not something else that would look
 * the same. A name that is one turn's alone always says it. Otherwise the line must be the turn's by its place and
 * its time, with no other story to it:
 */
function toldApart(log: Line[], turn: Turn, names: Format["names"]): boolean {
  if (names === "id") return true;
  const { end } = turn;
  const at = log.indexOf(end!);
  const from = log.indexOf(turn.start!);
  const before = log.slice(0, at);
  // The next turn's start stands before it: with no name, it looks like that one's end.
  if (names === "none" && before.slice(from + 1).some((l) => l.phase === "start" && !l.unread && !l.again && l.turn !== turn)) return false;
  /** Another turn that the line could be the late end of: one it may name, with no end in the log until here. */
  const other = before.some(
    (l) =>
      l.phase === "start" &&
      !l.unread &&
      l.turn !== turn &&
      (names === "none" || l.name === end!.name) &&
      !(l.turn!.end && before.includes(l.turn!.end) && toldApart(log, l.turn!, names)),
  );
  const since = before.slice(from + 1);
  // It is dated before the turn began. The clock was set back, or it is that other turn's.
  // (Or that of one whose start nobody can read.)
  if (end!.stamp !== undefined && end!.stamp < turn.start!.stamp! && (other || before.some((l) => l.unread))) return false;
  if (names === "number" && since.some((l) => l.unread)) return false;
  // It has no time, and an end like it stands before it: it may be that one, written again.
  if (names === "number")
    return end!.stamp !== undefined || !before.some((l) => l.phase === "end" && l.name === end!.name && l.stamp === undefined && !l.unread);
  // With no name either, it may be any turn's. So may one before it have been, or a line nobody can read: then the
  // turn may have been over, and another begun.
  return (
    end!.stamp !== undefined && !since.some((l) => l.unread || (l.phase === "end" && (l.stamp === undefined || (!l.again && l.stamp < turn.start!.stamp!))))
  );
}

/**
 * Whether nothing in the log speaks against a turn having been cut off: no end of it, no line that may be one, and
 * none that would make its client's own reader take the last turn for ended.
 */
function plainlyOpen(log: Line[], turn: Turn, format: Format, sets: number, copied: boolean): boolean {
  const from = log.indexOf(turn.start!);
  const since = log.slice(from + 1);
  // What is known of a line passed over is the read it was in, and the newest time in the log by then.
  const unread = log.some(
    (l, n) =>
      l.unread &&
      (n > from || copied || sets > 0 || l.readIn === turn.start!.readIn || turn.start!.stamp! <= Math.max(...log.slice(0, n).map((x) => x.stamp ?? 0))),
  );
  if (unread) return false;
  const ends = since.filter((l) => l.phase === "end");
  if (format.names === "id") return !ends.some((l) => !l.turn!.start) && !(ends.length && since.some((l) => l.phase === "start"));
  if (format.agent === claude) return !ends.some((l) => l.stamp === undefined || !l.again);
  return !ends.length;
}

// --- Living it -----------------------------------------------------------------------------------------------------

/** The snapshots under way, each done when it is let be; and of each one done, its folder and moment. */
const taking: Array<{ asked: Moment; done: () => void }> = [];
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
  const log = () => db.prepare("SELECT file, updated_at AS at FROM sessions WHERE key = ?").get(key) as { file: string; at: number } | undefined;
  /** The plugin in the Harness says every few seconds that the session is open. */
  const speak = () => {
    if (listed && table.has(pid) && format.agent === deepseek) writeFileSync(checkIn, JSON.stringify({ at: world.now(), host: pid }));
  };
  return {
    speak,
    alive: () => table.has(pid),
    /** Its client names the process it runs in now. */
    listed: () => listed && table.has(pid),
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
        grok: grokTurnEvidence(dirname(registry), log, evidence, world.now),
        deepseek: deepseekTurnEvidence(channel, log, evidence, world.now),
      }[format.agent.id as "claude" | "codex" | "grok" | "deepseek"];
      return (_session: string, turnAt: number) => says(id, turnAt);
    },
  };
}

/** Lives one history, and holds what is recorded against it. Returns how many turns it had, and how many couldn't be told. */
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
  let rest = "";
  const running = () => turns.at(-1)?.ended === undefined && turns.length > 0;
  const client = clients(db, format, id, key, running);
  mkdirSync(dirname(format.path), { recursive: true });
  const head = format.head.map(lineOf).join("");
  writeFileSync(format.path, head);
  /** How long each file is up to its last whole line, in bytes. */
  const whole = new Map([[format.path, Buffer.byteLength(head)]]);
  /** Writes a line's text, or with `then` its beginning, with that still to come. */
  const write = (text: string, then = "") => {
    appendFileSync(format.path, text);
    rest = then;
    if (!then) whole.set(format.path, whole.get(format.path)! + Buffer.byteLength(log.at(-1)!.text));
  };

  // The engine's side. It can be down.
  let run: { n: number; since: number; tracker: InstanceType<typeof TurnChanges>; pass: () => Promise<unknown[]>; read: () => void } | undefined;
  let runs = 0;
  /** What is dated before this was history when the first engine started. */
  let history = 0;
  let reads = 0;
  let copied = false;
  const up = () => {
    const engine = new Engine(db, [{ ...format.agent, discover: () => [format.path, format.copy].filter((path) => existsSync(path)) }], CHUNK);
    const since = world.now();
    const records = new TurnRecords(db, { since, now: world.now, ticks: world.ticks, evidence: client.evidence(), chunk: CHUNK });
    const tracker = new TurnChanges(db, engine, join(root, "data"), since, world.now, world.ticks);
    const pass = followTurns(engine, records, tracker);
    const read = () => {
      engine.discover();
      engine.poll();
    };
    run = { n: ++runs, since, tracker, pass, read };
    if (runs === 1) history = since - T - 30_000;
    tell(`${world.r}: engine ${runs} starts, at ${since - T}`);
  };
  const file = () =>
    db.prepare("SELECT f.path, f.offset FROM sessions s JOIN files f ON f.path = s.file WHERE s.key = ?").get(key) as
      | { path: string; offset: number }
      | undefined;
  const waiting = () => (db.prepare("SELECT COUNT(*) AS n FROM turn_marks WHERE waiting = 1").get() as { n: number }).n;
  const rows = () => db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY id").all(key) as any[];
  const measurements = () => db.prepare("SELECT id, turn_at, end_at, files FROM turn_changes WHERE session = ? ORDER BY id").all(key) as any[];
  /** The turns the log tells of, in its order, as far as it was read. */
  const told = () => turns.filter((t) => t.start?.readIn !== undefined);

  /** Lets every snapshot under way be done, and what waits for them. */
  const calm = async () => {
    do {
      for (const { done } of taking.splice(0)) done();
      await new Promise((ok) => setImmediate(ok));
    } while (taking.length);
    await run?.tracker.settled();
  };

  /** Whether the session's turn is open, by its log alone: what a message that waits for its end goes by. */
  const openly = () => {
    const isOpen = { claude: undefined, codex: codexTurnOpen, grok: grokTurnOpen, deepseek: deepseekTurnOpen }[format.agent.id as "claude"];
    const marks = log.filter((l) => l.phase);
    const last = turns.findLast((t) => t.start && log.includes(t.start));
    if (!isOpen || !last || rest || log.some((l) => l.unread)) return;
    const says = (isOpen as (file: string) => boolean | null)(format.path);
    const after = marks.slice(marks.indexOf(last.start!) + 1);
    // The last mark is a start: of a turn that runs, for all the log says. (One written again looks the same.)
    if (marks.at(-1)!.phase === "start") assert.equal(says, true, "a turn has begun, and nothing follows it");
    else if (after.includes(last.end!)) assert.equal(says, false, `the end of the turn at ${last.start!.stamp} is in its log`);
    else if (named && !after.some((l) => l.phase === "end" && l.name === last.name && (!l.again || l.stamp === undefined)))
      assert.equal(says, true, `no end of the turn at ${last.start!.stamp} is in its log`);
  };

  /** What the ledger says is so. Held after everything the engine does. */
  const holds = () => {
    openly();
    const recorded = rows();
    const those = told();
    const changes = new Map(measurements().map((m) => [m.id, m]));
    const inWords = () => `${recorded.map((x) => `${x.started_at - T} ${x.ended ?? "open"} ${x.ended_at && x.ended_at - T}`).join(", ")}`;
    if (!waiting())
      assert.deepEqual(
        recorded.map((x) => x.started_at - T),
        those.map((t) => t.start!.stamp),
        "one record per turn the log tells of, in the order they began",
      );
    for (const [n, x] of recorded.entries()) {
      const t = those[n];
      const which = `the turn at ${t.start!.stamp} (${inWords()})`;
      assert.equal(x.started_at - T, t.start!.stamp, which);
      if (x.ended === null) assert.equal(n, recorded.length - 1, `${which} is open with another begun`);
      else {
        assert.ok(t.ended, `${which} still runs, and is said to be over`);
        if (x.ended === "finished") assert.equal(t.how, "finished", which);
        if (x.ended === "interrupted") assert.equal(t.how, "cut off", which);
        const at = x.ended_at - T;
        if (x.end_timed && x.closed_by === "log") assert.equal(at, t.end?.stamp, `${which}: the time its log gives`);
        else assert.ok(world.showed(at, t.ended.r) || at === t.start!.stamp, `${which} had not ended by ${at}`);
      }
      if (x.changes === "recorded") {
        const row = changes.get(x.changes_id);
        assert.deepEqual([row?.turn_at, row?.end_at], [x.started_at, x.ended_at], `${which}: its row`);
        const [from, to] = JSON.parse(row.files)[0]
          .path.split(" ")
          .map((shot: string) => taken.get(shot)!);
        assert.ok(from.at.order > t.began.order && from.at.order < t.ended!.order, `${which}: its first snapshot was taken while it ran`);
        assert.ok(to.at.order > t.ended!.order, `${which}: its last snapshot was taken once it was over`);
      }
    }
    const measured = [...changes.values()].map((m) => {
      // (From its start, or from a later part of its prompt where the engine started between the two, or, with the clock
      // set back, where only the later one is dated late enough not to be taken for history.)
      const at = (l: Line) => l.phase === "start" && l.stamp === m.turn_at - T;
      const t = those.find((t) => at(t.start!)) ?? those.find((t) => (runs > 1 || t.start!.stamp! < history) && log.some((l) => l.turn === t && at(l)));
      assert.ok(t, `a measurement at ${m.turn_at - T}, where no turn began`);
      for (const shot of JSON.parse(m.files)[0].path.split(" ")) assert.equal(taken.get(shot)!.cwd, t.cwd, `the folder of the turn at ${t.start!.stamp}`);
      return t;
    });
    assert.equal(new Set(measured).size, measured.length, "one measurement per turn");
  };

  /** A read, with what goes wrong in it, and what it reads through. */
  const read = async () => {
    if (!run) return;
    world.wait(r.int(1, 5));
    client.speak();
    const before = { through: readThrough(db, key), at: file() };
    const unread = log.some((l) => l.unread);
    const attempt = (how: string) => {
      run!.read();
      tell(`${world.r}: a read${how}, at ${world.shows()}`);
      const now = readThrough(db, key);
      const at = file();
      const all = at && !waiting() && at.offset >= whole.get(at.path)!;
      // (Of two files of one session, the ledger knows one, the one it read last.)
      if (now !== before.through) assert.ok(all && (!unread || copied) && now === world.now(), "a time by which the log had been read, and all of it recorded");
      else if (all && !unread && at.offset !== before.at?.offset) assert.equal(now, world.now(), "read through");
      before.through = now;
      before.at = at;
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
    if (unwritable) for (const [n, x] of rows().entries()) if (x.changes === "pending") told()[n].unlinked = true;
    if (unwritable)
      for (const t of turns)
        if (t === turns.at(-1) || t.start?.readIn === undefined || !rows().some((x) => x.ended && x.started_at - T === t.start!.stamp)) t.unlinked = true;
    reads++;
    // (With an undone read before it, or alone: by now the log's lines are taken in. The last one may be half there.)
    for (const line of log)
      if (line.readIn === undefined) {
        line.readIn = reads;
        if (line === line.turn?.start) Object.assign(line.turn, { run: run.n, ...(rest && { cut: true }) });
      }
    if (!has("slow snapshots", 0.6)) await calm();
    if (unwritable) db.exec(WRITABLE);
    holds();
  };
  /** The engine looks at the open turns, once or twice. */
  const look = async (times = r.int(1, 2)) => {
    if (!run) return;
    for (let n = 0; n < times; n++) {
      world.wait(1);
      client.speak();
      const before = turns.at(-1);
      const shot = taking.length === 0;
      await run.pass();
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

  /** Writes a line: whole, or its beginning first. */
  const put = async (line: Line) => {
    log.push(line);
    tell(`${world.r}: ${line.what}`);
    if (!line.unread && has("split", 0.3)) {
      const cut = r.int(1, line.text.length - 2);
      write(line.text.slice(0, cut), line.text.slice(cut));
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
      what: `${size}${what}${what !== "other" && named ? ` ${turn.name}` : ""}, dated ${untimed ? "?" : stamp}${format.folders ? `, in ${basename(turn.cwd)}` : ""}`,
      text: lineOf(unread ? unreadable(line) : size ? long(r, line) : line),
      turn,
      ...(what !== "other" && { phase: what }),
      ...(what !== "other" && named && { name: turn.name }),
      ...(!untimed && { stamp }),
      ...(unread && { unread: true }),
    };
    if (what === "start" && !unread) turn.start ??= said;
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
    const before = log.filter((l) => l.phase && !l.unread);
    if (before.length && has("repeats", 0.35)) {
      const { what, ...line } = r.pick(before);
      await put({ ...line, what: `${what}, again`, again: true, readIn: undefined });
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
    if (features.has("copies") && r.chance(0.25) && log.length) {
      if (existsSync(format.copy)) rmSync(format.copy);
      else {
        mkdirSync(dirname(format.copy), { recursive: true });
        writeFileSync(format.copy, readFileSync(format.path));
        whole.set(format.copy, whole.get(format.path)!);
        copied = true;
      }
      tell(`${world.r}: a copy of the log ${existsSync(format.copy) ? "appears" : "is gone"}`);
      await read();
      if (run && file()) assert.ok(existsSync(file()!.path), "a session's log is one that is there");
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
    if (near?.start && (!named || near.name === turnName)) while (Math.abs(world.shows() - near.start.stamp!) < 2100) world.wait(700);
    const turn: Turn = { name: turnName, cwd: format.folders ? r.pick(FOLDERS) : home, began: world.moment(), sets: world.sets };
    turns.push(turn);
    await say("start", turn, { unread: has("unreadable lines", 0.12) });
    if (turn.start && format.names !== "id" && r.chance(0.25)) {
      world.wait(r.int(1, 1400));
      await say("start", turn); // the prompt in several parts
    }
    turn.sets = world.sets;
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
    } else if (how === "late") {
      Object.assign(turn, { ended: world.moment(), how: "finished" });
      owed.push({ turn, stamp: world.shows() });
    } else if (!final) Object.assign(turn, { ended: world.moment(), how: "silent" });
    world.wait(r.pick([0, 1, r.int(2, 60_000)]));
    if (r.chance(0.5)) await meanwhile();
  }

  // Everything is read, what couldn't be written is written now, and every snapshot is done.
  if (!run) up();
  await calm();
  run!.read();
  reads++;
  for (const line of log)
    if (line.readIn === undefined) Object.assign(line, { readIn: reads }, line === line.turn?.start && Object.assign(line.turn, { run: run!.n }) && {});
  await run!.pass();
  await calm();
  await run!.pass();
  await calm();
  holds();
  assert.equal(waiting(), 0);

  // And where the log tells it, it is said.
  let unsure = 0;
  const those = told();
  for (const [n, x] of rows().entries()) {
    const t = those[n];
    const which = `the turn at ${t.start!.stamp}`;
    const sure = t.how === "finished" && t.end !== undefined && toldApart(log, t, format.names);
    if (sure) assert.equal(x.ended, "finished", `${which}: its log says how it ended`);
    if (n < those.length - 1) assert.notEqual(x.ended, null, `${which}: another has begun`);
    const gone =
      t.how === "cut off" &&
      plainlyOpen(log, t, format, world.sets, copied) &&
      t.sets === world.sets &&
      !t.unlinked &&
      (!format.leaves || (t.seen !== undefined && t.seen.run === t.run && world.sets === 0)) &&
      !t.left;
    if (gone && n === those.length - 1) assert.equal(x.ended, "interrupted", `${which}: it was cut off, and that could be known`);
    if (t.how === "finished" && !sure) unsure++;
    // Its files were measured: from a snapshot known to be of a time it ran.
    const row = measurements().find((m) => m.turn_at - T === t.start!.stamp && m.end_at - T === t.end?.stamp);
    if (sure && row && !t.unlinked && x.end_timed) {
      const [from] = JSON.parse(row.files)[0].path.split(" ");
      const shot = taken.get(from)!;
      if (!t.cut && shot.at.order < t.ended!.order && t.end!.stamp! > world.latest(shot.asked.r, shot.at.r))
        assert.equal(x.changes, "recorded", `${which}: it was measured`);
    }
    if (x.changes === "pending") assert.equal(x.ended, null, `${which}: no record waits for a measurement that is over`);
  }
  return { turns: turns.length, finished: turns.filter((t) => t.how === "finished").length, unsure };
}

/** Every history: each agent's log with each thing by itself, then with several at once. */
function* names(): Generator<{ name: string; kind: string; features: Set<Feature> }> {
  const kinds = Object.keys(formats("x", FOLDERS[0]));
  for (const kind of kinds) {
    for (const f of [undefined, ...FEATURES])
      for (let n = 0; n < 6; n++) yield { name: `${kind}, ${f ?? "plain"} ${n}`, kind, features: new Set(f ? [f] : []) };
    for (let n = 0; n < 60; n++) {
      const r = random(SEED + n);
      yield { name: `${kind}, mixed ${n}`, kind, features: new Set(FEATURES.filter(() => r.chance(0.4))) };
    }
  }
}

test("what is recorded and measured of a session's turns is what happened, or says that it isn't known: over generated histories", async (context) => {
  stubSnapshots(context);
  // One ledger for them all, each a session of its own: to make one takes longer than to live through a history.
  let db = openDb(":memory:");
  const only = process.env.AC_TURN_RULES_ONLY;
  if (!only) for (const say of ["log", "error"] as const) context.mock.method(console, say, () => {});
  let lived = 0;
  const all = { turns: 0, finished: 0, unsure: 0 };
  const failed: string[] = [];
  for (const { name, kind, features } of names()) {
    if (only && name !== only) continue;
    const seed = [...name].reduce((sum, c) => Math.imul(sum, 31) + c.charCodeAt(0), SEED);
    try {
      const had = await live(db, name, random(seed), kind, features, only ? (what) => console.log(what) : () => {});
      lived++;
      for (const what of ["turns", "finished", "unsure"] as const) all[what] += had[what];
      // Where every end is written in its place with its time, and every line can be read, the log always tells.
      if (!(["clock", "late ends", "unreadable lines", "untimed"] as const).some((f) => features.has(f)))
        assert.equal(had.unsure, 0, "the log tells how each of its turns ended");
      // Nothing of it is left for the next one to look at.
      for (const table of ["files", "turn_records", "turn_marks", "turn_changes", "turn_logs_read", "events", "sessions"]) db.exec(`DELETE FROM ${table}`);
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
  assert.ok(lived >= 600 && all.turns >= 1500, `${lived} histories, ${all.turns} turns`);
  assert.ok(all.unsure < all.finished / 4, `of ${all.finished} turns that ended, the log can't tell it of ${all.unsure}`);
});
