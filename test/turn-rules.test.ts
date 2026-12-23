// The rules the turn records and the file-change tracker keep between them (src/turn-records.ts, at its top), held
// to over generated histories. Each history is a few turns of one session as they really happened, written as its
// agent writes its log, and read by the engine as main.ts runs it. What happened is known, so what must be recorded
// and measured is known, whatever happens on the way:
//
// - marks repeated, reordered within a read, split between reads, a line half written when it is read;
// - the client's own turn names there, missing, or used again;
// - the session's folder changing from turn to turn;
// - the agent dying at any point, and going on later, with what its client leaves behind of the process: a registry
//   that still names a dead one, or never named the one that runs now, looked at by the engine or not;
// - an end written after the next turn began, and an end with no time;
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
const { codex } = await import("../src/agents/codex.ts");
const { grok } = await import("../src/agents/grok.ts");
const { deepseek } = await import("../src/agents/deepseek.ts");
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

// --- What happened -------------------------------------------------------------------------------------------------

/** A line of the log, and what it says. `unread`: it is too long to be read at all. */
interface Said {
  at: number;
  /** What the line is, in a word, for a failure to tell. */
  what: string;
  text: string;
  unread?: true;
  /** It has no time of its own. */
  untimed?: true;
  /** The turn whose start it is, or a part of it. */
  starts?: Turn;
  /** The turn that begins with it, and the one that ends with it. */
  begins?: Turn;
  ends?: Turn;
}
/** A turn as it really was, and how it must be recorded. */
interface Turn {
  start: number;
  cwd: string;
  /** When and how it ended. Null while it is still open when the history ends. */
  end: number | null;
  ended: "finished" | "interrupted" | "unknown" | null;
  /** The next turn the log tells of. */
  next?: Turn;
  /** Its end has no time in the log: `end` is the latest it can have been. */
  untimed?: true;
  /** The next turn began in the same instant, and that is all that ended this one. */
  instant?: true;
  /** Its files can't be measured: an engine that never saw it begin, or was gone before it ended. */
  unmeasured?: true;
  /** When the engine that measures it began, and first looked at its folder. */
  looked?: { since: number; at: number };
  /** Its record or its measurement met a ledger that couldn't be written: its record may name no row. */
  unlinked?: true;
}
/** What the test does next: more of the log is written and read, or the agent dies. */
type Step =
  | {
      do: "read";
      lines: string[];
      text: string;
      at: number;
      said: Said[];
      passes: boolean;
      undo?: "at a mark" | "at the end";
      unwritable?: true;
      /** The engine was down while these lines were written, and for this long after. */
      down?: number;
      /** The engine looks at the open turns twice, while the agent runs. */
      look: boolean;
      settle: boolean;
    }
  /** The agent runs, in a process its client names or not. */
  | { do: "open"; at: number; listed: boolean }
  /** `tidy`: what named its process is gone with it. */
  | { do: "die"; turn?: Turn; tidy: boolean }
  | { do: "copy" }
  | { do: "uncopy" }
  | { do: "restart" };
interface History {
  format: Format;
  /**
   * Its lines stand out of order or twice, and carry no name that is one turn's alone: what the client says of its
   * open turn, by its own log, can be of another. (With such names that is so only after an older turn's start.)
   */
  doubtful: boolean;
  turns: Turn[];
  steps: Step[];
}

/** What a history has in it. One thing at a time, or several at once. */
const FEATURES = [
  "repeats",
  "reorder",
  "split",
  "deaths",
  "processes",
  "late ends",
  "undone",
  "long lines",
  "unreadable lines",
  "untimed",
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

function history(name: string, r: Random, kind: string, features: Set<Feature>): History {
  const id = idOf(name);
  const home = r.pick(FOLDERS);
  const format = formats(id, home)[kind];
  const named = format.names !== "none";
  const has = (f: Feature, chance: number) => features.has(f) && r.chance(chance);
  const turns: Turn[] = [];
  /** Lines in the order they were written, in stretches the agent didn't die in. */
  const lives: Array<{ said: Said[]; died?: Turn | true }> = [{ said: [] }];
  const say = (what: "start" | "end" | "other", at: number, turn: string, cwd: string, unread = false, of: Pick<Said, "begins" | "ends" | "starts"> = {}) => {
    const line = what === "other" ? format.other(at, cwd) : format[what](at, turn, cwd);
    // An end that names its turn needs no time to say which it ends. (No reader could place one that names none.)
    const untimed = what === "end" && named && !unread && has("untimed", 0.6);
    if (untimed) for (const time of ["timestamp", "time"]) delete line[time];
    if (untimed && of.ends) of.ends.untimed = true;
    const size = unread ? "unreadable " : has("long lines", 0.25) ? "long " : "";
    const text = lineOf(unread ? unreadable(line) : size ? long(r, line) : line);
    const which = what === "other" || !named ? "" : ` ${turn}`;
    lives.at(-1)!.said.push({
      at,
      what: `${size}${what} ${untimed ? "?" : at}${which}${format.folders ? ` in ${basename(cwd)}` : ""}`,
      text,
      ...(untimed && { untimed }),
      ...(unread && { unread: true }),
      ...of,
    });
  };

  // The turns, one after another. Each ends as its log says, or some other way.
  let at = 1000;
  let number = 0;
  const count = r.int(2, 5);
  /** An end that is written only after the next turn began: the client's name says whose it is. */
  let late: string | undefined;
  for (let n = 0; n < count; n++) {
    const last = turns.at(-1);
    const cwd = format.folders ? r.pick(FOLDERS) : home;
    // The Harness counts its turns up, and starts again lower when a session is taken back to an earlier one.
    // (Not where nothing could tell the two of one number apart: the first one's end still to be written, or its
    // start less than two seconds before, or ends that only a number tells of.)
    const apart = (last === undefined || at - last.start >= 2000) && !features.has("untimed");
    number = number > 0 && !late && apart && r.chance(0.25) ? r.int(1, number) : number + 1;
    const turnName = format.names === "number" ? String(number) : `turn-${n}`;
    // Its start can't be read: the log doesn't tell of this turn. Only after one that ended, so nothing is unclear.
    // (What became of a turn whose process died may be unclear, where its client can leave that process unnamed.)
    const unclear = format.leaves && lives.length > 1 && !lives.at(-1)!.said.length;
    const untold = last?.ended !== null && !late && !unclear && has("unreadable lines", 0.15);
    const turn: Turn = { start: at, cwd, end: null, ended: null };
    // One the log said nothing more of is over by the time the next begins.
    if (last?.ended === null) Object.assign(last, { end: at, ended: "unknown", ...(last.start === at && { instant: true }) });
    say("start", at, turnName, cwd, untold, untold ? {} : { begins: turn, starts: turn, ends: last });
    if (!untold) {
      if (last) last.next = turn;
      turns.push(turn);
    }
    const overlapped = late !== undefined;
    if (late) {
      at += r.int(1, 400);
      say("end", at, late, cwd); // too late: that turn was over when this one began
      late = undefined;
    } else if (!untold && r.chance(0.3)) {
      // The prompt in several parts. Codex names each task once: there it is the same line again.
      const part = format.names === "id" ? at : at + r.int(0, 1500);
      say("start", part, turnName, cwd, false, { starts: turn });
      at = part;
    }
    at += r.int(2100, 9000);
    for (let k = r.int(0, 2); k > 0; k--) {
      say("other", at, turnName, cwd, has("unreadable lines", 0.2));
      at += r.int(1, 3000);
    }
    const final = n === count - 1;
    if (has("deaths", 0.35) || (overlapped && has("late ends", 0.5))) {
      // The agent dies here: what it did is in the log, and that it died is not.
      if (!untold) turn.ended = "interrupted";
      lives.at(-1)!.died = untold ? true : turn;
      lives.push({ said: [] });
      at += r.pick([30_000, 60_000]);
      continue;
    }
    const how = r.pick([
      "ends",
      "ends",
      "ends",
      ...(named && !final ? ([...Array(features.has("late ends") ? 4 : 1).fill("late" as const), "close"] as const) : []),
      "nothing",
    ] as const);
    if (untold) {
      if (how === "ends") say("end", at, turnName, cwd);
      at += r.int(2100, 5000);
    } else if (how === "ends") {
      const lost = has("unreadable lines", 0.3);
      say("end", at, turnName, cwd, lost, lost ? {} : { ends: turn });
      if (!lost) Object.assign(turn, { end: at, ended: "finished" });
      at += lost ? r.int(2100, 5000) : r.pick([0, 1, r.int(2, 60_000)]);
    } else if (how === "late") {
      late = turnName;
      at += r.int(1, 5000);
    } else if (how === "close") {
      // The next one begins within two seconds of this one's start, or in the same instant: only the names tell.
      // Nothing else is said in between.
      const said = lives.at(-1)!.said;
      while (said.at(-1)!.at > turn.start) said.pop();
      at = turn.start + r.pick([0, r.int(1, 1900)]);
    } else at += r.int(2100, 9000);
  }

  // Marks read again: the same line, somewhere later in the log.
  if (features.has("repeats"))
    for (const [n, life] of lives.entries())
      for (const line of life.said.filter((l) => !l.unread && r.chance(0.35))) {
        const into = lives[r.int(n, lives.length - 1)].said;
        into.splice(into === life.said ? r.int(into.indexOf(line) + 1, into.length) : r.int(0, into.length), 0, line);
      }

  // How it is written and read: cut into reads, with what goes wrong in each.
  const steps: Step[] = [];
  /** Lines stand as they were written: one with no time has only its place to say when. */
  const reorder = features.has("reorder") && !features.has("untimed");
  let head = format.head.map(lineOf).join("");
  /** The start of a line that was half written when the read before came. */
  let half = "";
  for (const [n, life] of lives.entries()) {
    const reads: Said[][] = [[]];
    if (life.said.length) steps.push({ do: "open", at: Math.min(...life.said.map((l) => l.at)) - 400, listed: !(format.leaves && has("processes", 0.4)) });
    for (const line of life.said) {
      reads.at(-1)!.push(line);
      if (has("split", 0.4)) reads.push([]);
    }
    for (const [k, lines] of reads.entries()) {
      if (reorder && r.chance(0.7)) {
        // Lines of one instant keep their order: nothing else could tell it.
        const times = [...new Set(lines.map((l) => l.at))].map((t) => ({ t, by: r.int(0, 1000) })).sort((a, b) => a.by - b.by);
        const place = new Map(times.map(({ t }, i) => [t, i]));
        lines.sort((a, b) => place.get(a.at)! - place.get(b.at)!);
      }
      let text = lines.map((l) => l.text).join("");
      if (half) text = text.slice(half.length);
      half = "";
      const next = reads[k + 1]?.[0];
      if (next && has("split", 0.5)) half = next.text.slice(0, r.int(1, next.text.length - 2));
      // The next read's own order is only known when it comes: with reordering on, nothing is half written.
      if (reorder) half = "";
      at = Math.max(0, ...lines.map((l) => l.at), half ? next!.at : 0);
      steps.push({
        do: "read",
        lines: lines.map((l) => l.what),
        text: head + text + half,
        at,
        said: lines,
        passes: lines.some((l) => l.unread),
        settle: r.chance(0.5),
        ...(has("undone", 0.4) && { undo: r.pick(["at a mark", "at the end"] as const) }),
        ...(has("unwritable", 0.3) && { unwritable: true as const }),
        ...(has("downtime", 0.4) && { down: r.pick([10, 4000, 25_000, 60_000]) }),
        // Just before it dies the engine has seen it run, unless what that is needed for is the point. (Not with a
        // line half written: whether the turn is over is what that line is about to say.)
        look: !half && (k === reads.length - 1 && life.died ? !features.has("processes") || r.chance(0.5) : r.chance(0.3)),
      });
      head = "";
      if (has("restarts", 0.25)) steps.push({ do: "restart" });
    }
    if (life.died) steps.push({ do: "die", ...(life.died !== true && { turn: life.died }), tidy: has("processes", 0.4) });
    else if (n < lives.length - 1) throw new Error("only a death ends a life");
  }
  if (features.has("copies")) {
    const from = r.int(2, steps.length); // once something was written
    const to = r.int(from, steps.length);
    steps.splice(to, 0, { do: "uncopy" });
    steps.splice(from, 0, { do: "copy" });
  }
  return { format, turns, steps, doubtful: !["claude", "codex"].includes(kind) && (reorder || features.has("repeats")) };
}

// --- Living it -----------------------------------------------------------------------------------------------------

/** Stands in for the git work: a snapshot names the folder it was taken in. */
function stubSnapshots(context: any) {
  let taken = 0;
  context.mock.method(WorkspaceSnapshots.prototype, "snapshot", async (cwd: string) => `${basename(cwd)}#${++taken}`);
  context.mock.method(WorkspaceSnapshots.prototype, "diff", async (cwd: string, from: string, to: string) => [
    { status: "M", path: `${basename(cwd)} ${from.split("#")[0]} ${to.split("#")[0]}`, binary: false, added: 1, removed: 0 },
  ]);
  context.mock.method(WorkspaceSnapshots.prototype, "tidy", () => {});
}

const UNDO = {
  "at a mark": `
    CREATE TRIGGER undo_record BEFORE INSERT ON turn_records BEGIN SELECT RAISE(ABORT, 'undone'); END;
    CREATE TRIGGER undo_end BEFORE UPDATE OF ended ON turn_records BEGIN SELECT RAISE(ABORT, 'undone'); END;
    CREATE TRIGGER undo_kept BEFORE INSERT ON turn_marks_kept BEGIN SELECT RAISE(ABORT, 'undone'); END;`,
  "at the end": "CREATE TRIGGER undo_offset BEFORE UPDATE OF offset ON files BEGIN SELECT RAISE(ABORT, 'undone'); END;",
};
const REDO = "DROP TRIGGER IF EXISTS undo_record; DROP TRIGGER IF EXISTS undo_end; DROP TRIGGER IF EXISTS undo_kept; DROP TRIGGER IF EXISTS undo_offset;";
const UNWRITABLE = `
  CREATE TRIGGER no_record BEFORE INSERT ON turn_records BEGIN SELECT RAISE(ABORT, 'not now'); END;
  CREATE TRIGGER no_change BEFORE UPDATE ON turn_records BEGIN SELECT RAISE(ABORT, 'not now'); END;`;
const WRITABLE = "DROP TRIGGER no_record; DROP TRIGGER no_change;";

/** What the agent's client shows of its process, and the processes there are. */
function clients(db: ReturnType<typeof openDb>, h: History, id: string, key: string, clock: { t: number }) {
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
    if (listed && table.has(pid) && h.format.agent === deepseek) writeFileSync(checkIn, JSON.stringify({ at: clock.t, host: pid }));
  };
  return {
    speak,
    /** Its client names the process it runs in now. */
    listed: () => listed && table.has(pid),
    open(at: number, named: boolean) {
      table.set(++pid, T + at);
      listed = named;
      if (named && h.format.agent === grok) writeFileSync(registry, JSON.stringify([{ session_id: id, pid, cwd: root, opened_at: iso(at + 100) }]));
      speak();
    },
    die(tidy: boolean) {
      table.delete(pid);
      if (tidy) writeFileSync(registry, "[]");
      if (tidy && listed && h.format.agent === deepseek) writeFileSync(checkIn, JSON.stringify({ ended: clock.t }));
    },
    /** What an engine that starts now makes of it: the integrations' own evidence. */
    evidence() {
      const running = new ProcessEvidence({
        isAlive: (n) => table.has(n),
        lookUp: async (pids) =>
          new Map(pids.map((n) => [n, table.has(n) ? { start: String((BigInt(table.get(n)!) + 11_644_473_600_000n) * 10_000n), path: null } : null])),
      });
      const busy = () => db.prepare("SELECT 1 FROM turn_records WHERE session = ? AND ended IS NULL").get(key) !== undefined;
      const view = () => ({ live: new Map(table.has(pid) ? [[id, { pid, status: busy() ? "running" : "idle" }]] : []), unavailable: new Map() });
      const says = {
        claude: claudeTurnEvidence(view as any),
        codex: codexIntegration(db, { threadOpen: () => table.has(pid) } as any).turnEvidence!,
        grok: grokTurnEvidence(dirname(registry), log, running, () => clock.t),
        deepseek: deepseekTurnEvidence(channel, log, running, () => clock.t),
      }[h.format.agent.id as "claude" | "codex" | "grok" | "deepseek"];
      return (_session: string, turnAt: number) => says(id, turnAt);
    },
  };
}

async function live(db: ReturnType<typeof openDb>, name: string, h: History) {
  const { format, turns } = h;
  const id = idOf(name);
  const key = `${format.agent.id}:${id}`;
  const clock = { t: T };
  const client = clients(db, h, id, key, clock);
  const start = (since: number) => {
    const engine = new Engine(db, [{ ...format.agent, discover: () => [format.path, format.copy].filter((path) => existsSync(path)) }], CHUNK);
    const records = new TurnRecords(db, { since, now: () => clock.t, evidence: client.evidence(), chunk: CHUNK });
    const tracker = new TurnChanges(db, engine, join(root, "data"), since, () => clock.t);
    const pass = followTurns(engine, records, tracker);
    const read = () => {
      engine.discover();
      engine.poll();
    };
    return { since, tracker, pass, read };
  };
  const offset = () => (db.prepare("SELECT offset FROM files WHERE path = ?").get(format.path) as { offset: number } | undefined)?.offset ?? 0;
  const kept = () => (db.prepare("SELECT COUNT(*) AS n FROM turn_marks_kept").get() as { n: number }).n;
  const rows = () => db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY started_at, id").all(key) as any[];
  mkdirSync(dirname(format.path), { recursive: true });
  writeFileSync(format.path, "");

  let run = start(T);
  /** Something was passed over, by the read so far; and the last time the log had been read through. */
  let passed: number | undefined;
  let through: number | null = null;
  /** As `passed`, for the second copy of the log. */
  let copied: number | undefined;
  const logOf = () => (db.prepare("SELECT file FROM sessions WHERE key = ?").get(key) as { file: string | null } | undefined)?.file;
  /** The newest time in the log so far. */
  const reached = () => (db.prepare("SELECT updated_at AS at FROM sessions WHERE key = ?").get(key) as { at: number | null } | undefined)?.at ?? T;
  /** The turns that are over, and the ones that have begun, by the lines read so far and the agent's deaths. */
  const over = new Set<Turn | undefined>();
  const begun = new Set<Turn | undefined>();
  /** The turn that began last, of what was read. */
  let latest: Turn | undefined;
  /** Those with an older turn's start after theirs in the log. */
  const doubted = new Set<Turn>();
  /** Until when this engine has known the process that runs now, where its client names it. */
  let known: number | undefined;
  /** This engine is gone, and another starts: what it was measuring is lost, and what it knew. */
  const restart = async () => {
    await run.tracker.settled();
    for (const t of begun) if (t && !over.has(t)) t.unmeasured = true;
    known = undefined;
    run = start(clock.t);
  };
  /** A pass of the engine's, or two, over the open turns while the agent runs: it concludes nothing. */
  const look = async () => {
    for (let n = 0; n < 2; n++) {
      clock.t += 1;
      client.speak();
      assert.deepEqual(await run.pass(), [], "an agent that isn't known to be gone has no turn closed for it");
      if (client.listed() && rows().some((x) => x.ended === null)) known = clock.t;
    }
    await run.tracker.settled();
    through = readThrough(db, key);
  };

  for (const [n, step] of h.steps.entries()) {
    if (step.do === "open") client.open(step.at, step.listed);
    else if (step.do === "copy" || step.do === "uncopy") {
      if (step.do === "uncopy") rmSync(format.copy);
      else {
        mkdirSync(dirname(format.copy), { recursive: true });
        writeFileSync(format.copy, readFileSync(format.path));
      }
      clock.t += 1;
      run.read();
      const now = readThrough(db, key);
      if (passed !== undefined) assert.equal(now, through, "nothing past a line that wasn't read");
      through = now;
      // The copy's lines were read just now, those that couldn't be read among them.
      copied = step.do === "copy" && passed !== undefined ? reached() : undefined;
      assert.ok(!logOf() || existsSync(logOf()!), "a session's log is one that is there");
    } else if (step.do === "read") {
      appendFileSync(format.path, step.text);
      clock.t = Math.max(clock.t, T + 1) + 1;
      // The engine reads soon after a line is written, never before.
      clock.t = Math.max(clock.t, T + step.at + 5);
      client.speak();
      if (step.down !== undefined) {
        // It comes back before anything more is written.
        const next = h.steps.slice(n + 1).find((s) => s.do === "read" && s.said.length) as { said: Said[] } | undefined;
        const dies = next && h.steps.slice(n, h.steps.indexOf(next as Step)).some((s) => s.do === "die");
        const until = next ? T + Math.min(...next.said.map((l) => l.at)) - (dies ? 30_000 : 1) : Number.POSITIVE_INFINITY;
        clock.t = Math.max(clock.t, Math.min(clock.t + step.down, until));
        await restart();
        clock.t += 1;
      }
      const before = offset();
      if (step.undo) {
        db.exec(UNDO[step.undo]);
        run.read();
        await run.tracker.settled();
        db.exec(REDO);
        if (offset() === before) assert.equal(readThrough(db, key), through, "an undone read reads nothing through");
        through = readThrough(db, key);
        clock.t += 7;
      }
      if (step.unwritable) {
        db.exec(UNWRITABLE);
        for (const t of [...begun, ...step.said.map((l) => l.begins)]) if (t && !over.has(t)) t.unlinked = true;
      }
      run.read();
      for (const line of step.said) {
        const { begins, ends } = line;
        if (begins && !begun.has(begins)) {
          // An engine measures a turn that began a little before it did, not one from long before.
          if (T + begins.start < run.since - 30_000) begins.unmeasured = true;
          begins.looked = { since: run.since, at: clock.t };
        }
        if (ends && line.untimed && !over.has(ends)) {
          ends.end = clock.t - T; // it had ended by the time it was read
        }
        if (line.starts && latest && turns.indexOf(line.starts) < turns.indexOf(latest)) doubted.add(latest);
        else latest = line.starts ?? latest;
        begun.add(begins);
        over.add(ends);
      }
      if (step.passes) passed = Math.max(passed ?? 0, reached());
      const now = readThrough(db, key);
      if (passed !== undefined || kept()) assert.equal(now, through, "nothing past a line that wasn't read, or a mark that waits");
      else if (step.text && offset() > before && !step.undo) assert.equal(now, clock.t, "read through");
      through = now;
      if (step.settle) await run.tracker.settled();
      if (step.unwritable) db.exec(WRITABLE);
      if (step.look) await look();
    } else if (step.do === "restart") await restart();
    else {
      // The plugin in the Harness spoke for the session until it died: later than the engine last looked.
      if (known !== undefined && format.agent === deepseek && !step.tidy) known = clock.t;
      client.die(step.tidy);
      clock.t += 20_000;
      await run.pass();
      clock.t += 1000;
      await run.pass();
      await run.tracker.settled();
      through = readThrough(db, key);
      const { turn } = step;
      // That its process is gone is known where the client would name every process there is, or where this very
      // engine saw the one the turn began in.
      const told = !format.leaves || (known !== undefined && turn !== undefined && T + turn.start <= known);
      known = undefined;
      if (turn && told) {
        turn.end = clock.t - T;
        over.add(turn);
        // A line that couldn't be read may have said how it ended, if it began by then.
        const unread = logOf() === format.copy ? copied : passed;
        if (unread !== undefined && T + turn.start <= unread) turn.ended = "unknown";
        // Where the client's word for whether its last turn is open can be of another turn, the ending may not be
        // known, which is never the wrong word for it.
        else if ((h.doubtful || doubted.has(turn)) && rows().at(-1).ended === "unknown") turn.ended = "unknown";
      } else if (turn) Object.assign(turn, turn.next ? { end: turn.next.start, ended: "unknown" } : { end: null, ended: null });
    }
    await run.tracker.settled();
    // After every pass: a record waits for its measurement only while its turn is open.
    const looked = step.do === "die" || step.do === "restart" || (step.do === "read" && step.look);
    for (const x of rows()) if (x.changes === "pending" && looked) assert.equal(x.ended, null, "no pending record outlives its turn");
  }
  await run.pass(); // what couldn't be written is written now
  await run.tracker.settled();

  // One record per turn, as it was.
  const ends = (x: { ended: string | null; ended_at: number | null }) => (x.ended === null ? "open" : `${x.ended} ${x.ended_at! - T}`);
  const all = [...turns].sort((a, b) => a.start - b.start);
  assert.deepEqual(
    rows().map((x) => `${x.started_at - T} ${ends(x)}${x.end_timed ? "" : ", or before"}`),
    all.map((t) => `${t.start} ${t.ended ? `${t.ended} ${t.end}` : "open"}${t.untimed ? ", or before" : ""}`),
    "one record per turn, each ended as it did",
  );
  // One measurement per turn, from its start to its end, in the folder it began in.
  const measured = db.prepare("SELECT id, turn_at, end_at, files FROM turn_changes WHERE session = ? ORDER BY turn_at, id").all(key) as any[];
  const whole = all.filter((t) => t.end !== null && !t.instant && !t.unmeasured);
  assert.deepEqual(
    measured.map((m) => `${m.turn_at - T} ${m.end_at - T} ${JSON.parse(m.files)[0].path}`),
    whole.map((t) => `${t.start} ${t.end} ${Array(3).fill(basename(t.cwd)).join(" ")}`),
    "one measurement per turn, in its folder",
  );
  // And each record says where its own stands.
  for (const [n, x] of rows().entries()) {
    const t = all[n];
    const row = measured.find((m) => m.id === x.changes_id);
    // One that was over before its engine first looked at its folder has a row, as it always had, and wasn't measured.
    const missed = t.end !== null && t.looked !== undefined && T + t.start < t.looked.since && T + t.end <= t.looked.at;
    const must = t.unmeasured || t.instant || missed ? "none" : t.end === null ? "pending" : "recorded";
    if (!(t.unlinked && x.changes === "none")) assert.equal(x.changes, must, `the turn at ${t.start}`);
    if (x.changes === "recorded") assert.deepEqual([row?.turn_at, row?.end_at], [x.started_at, x.ended_at]);
  }
  assert.equal(kept(), 0);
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

test("one record and one settled measurement per turn, in its own folder, and nothing unread is read through: over generated histories", async (context) => {
  stubSnapshots(context);
  // One ledger for them all, each a session of its own: to make one takes longer than to live through a history.
  let db = openDb(":memory:");
  const only = process.env.AC_TURN_RULES_ONLY;
  if (!only) for (const say of ["log", "error"] as const) context.mock.method(console, say, () => {});
  let lived = 0;
  let turns = 0;
  const failed: string[] = [];
  for (const { name, kind, features } of names()) {
    if (only && name !== only) continue;
    const seed = [...name].reduce((sum, c) => Math.imul(sum, 31) + c.charCodeAt(0), SEED);
    const h = history(name, random(seed), kind, features);
    if (only)
      console.log([...h.turns, ...h.steps].map((x) => JSON.stringify(x, (k, v) => (k === "text" || k === "said" || k === "next" ? undefined : v))).join("\n"));
    try {
      await live(db, name, h);
      lived++;
      turns += h.turns.length;
      // Nothing of it is left for the next one to look at.
      for (const table of ["files", "turn_records", "turn_changes", "turn_logs_read", "events", "sessions"]) db.exec(`DELETE FROM ${table}`);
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
  if (!only) assert.ok(lived >= 600 && turns >= 1500, `${lived} histories, ${turns} turns`);
});
