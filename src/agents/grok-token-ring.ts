// Cursor's desktop host (Grok Build) keeps its conversations encrypted, but logs
// the token counts of each model call it makes from this computer in
// ~/.grok/agent-host-daemon/daemon.log ("client token ring" lines).
//
// - One reading is one call: the host logs "RunInference invocation=<turn>-<step>"
//   before each, and one reading after it.
// - Input includes what was read from the cache, like every agent's here.
// - A reading names no session. The call's turn does, through the turn's start
//   line, or for a retry through the turn it retries. When several sessions are
//   calling at once, the one whose context the reading continues gets it. That
//   is a guess: it decides where a call is shown, and never whether it counts.
//   Such sessions are "shared", and their usage is taken from here only.
// - The format is undocumented. What can't be read or tied to a call makes the
//   count incomplete, never wrong.
//
// Only numbers, times, model names and ids are taken. No log text is kept.
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.ts";
import type { Db } from "../db.ts";
import { CURSOR_AGENT, CURSOR_LOG } from "../grok-usage.ts";
import { readJsonFile, writeJsonFile } from "../json-file.ts";
import { logOnce, recovered } from "../log-once.ts";
import { writeTransaction } from "../transaction.ts";
import { usageCounts } from "./grok-build-usage.ts";
import { grokBuildAliases } from "./grok-build.ts";
import type { HostLog } from "./grok-native-usage.ts";

const ID = "([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})";
const CALL = new RegExp(`^\\[agent-harness\\] [^"]{0,200}: RunInference invocation=${ID}-\\d+-\\w+$`);
const SESSION = new RegExp(`\\bconversationId"?: ?"${ID}"`);
const TURN = new RegExp(`\\bgenerationUUID"?: ?"${ID}"`);
const REQUEST = new RegExp(`\\brequestId"?: ?"${ID}"`);
const ORIGINAL = new RegExp(`\\boriginalRequestId"?: ?"${ID}"`);
/** The host's own line, in either of its two forms, and not one that only quotes it. */
const said = (what: string) => new RegExp("^(?:@\\S+: |\\S+ +[A-Z]+ +)" + what);
const READING = said("Setting token details for client token ring\\b");
const STARTED = said("Selected Agent Host turn runtime\\b");
const TRIED = said("\\[managed_local_agent_retries\\] ");
const entry =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) DEBUG Setting token details for client token ring (?:ctx=\S+ )?meta=\{((?:\w+: (?:"[^"\\\r\n]{0,160}"|\w+), )*)usedTokens: (\d+), maxTokens: (\d+), inputTokens: (\d+), outputTokens: (\d+), cacheReadTokens: (\d+), cacheWriteTokens: (\d+)\}$/;
/** A fresh session's first call is about this size: the tools and instructions alone. */
const FIRST_CONTEXT = 20_000;
/** How many guessed readings can still be given to another call. Far more than are ever open. */
const GUESSES = 200;

/** A copy of its own: a part of a line would keep everything read with it in memory. */
const copy = (text: string) => Buffer.from(text).toString();
const find = (pattern: RegExp, text: string) => {
  const found = pattern.exec(text)?.[1];
  return found && copy(found);
};

export interface LoggedCall {
  key: string;
  /** Unknown when nothing in the log ties the call, or one it could be, to a session. */
  session?: string;
  /** Every session it could belong to, when it could be more than one call's. */
  shared?: string[];
  /** Its session was guessed, and a later line gave it another. */
  moved?: boolean;
  /** No call was waiting for it, so it isn't counted. */
  stray?: boolean;
  model: string;
  at: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface Call {
  turn: string;
  session?: string;
  /** open: a reading may come. answered: it must have had one. failed: it may have had none. */
  state: "open" | "answered" | "failed";
  /** Has a reading, and whether that one can be no other call's. */
  read?: "guessed" | "sure";
}
interface Guess {
  logged: LoggedCall;
  used: number;
  call: Call;
  could: Call[];
  /** The context of the session it was given to, before it. */
  before?: number;
}

/** Reads the log's lines in order. `take` gives the readings since it was last called, and those that got another session. */
export function cursorLogParser(now = Date.now) {
  /** A turn's session, and the turn a retry belongs to. */
  const sessions = new Map<string, string>();
  const original = new Map<string, string>();
  /** Turns under way. */
  const active = new Set<string>();
  /** The latest call of each session, or of a turn without one. A session makes one call at a time. */
  const latest = new Map<string, Call>();
  /** How large each one's context was after its latest call. */
  const context = new Map<string, number>();
  /** Readings that could be another call's, oldest first. */
  let guesses: Guess[] = [];
  /** Sessions with a turn that Cursor ran on its own servers: that turn's tokens aren't in the log. */
  const elsewhere = new Set<string>();
  const found = new Map<string, LoggedCall>();
  const same = { at: 0, keys: new Map<string, number>() };
  let unread = false;

  const first = (turn: string) => original.get(turn) ?? turn;
  const owner = ({ session, turn }: Pick<Call, "session" | "turn">) => session ?? turn;
  function remember(call: Call, size: number | undefined) {
    if (size === undefined) context.delete(owner(call));
    else context.set(owner(call), size);
  }

  function give(guess: Guess, call: Call) {
    const { call: from, logged } = guess;
    guess.call = call;
    from.read = guesses.some((g) => g.call === from) ? "guessed" : undefined;
    if (!from.read) remember(from, guess.before);
    guess.before = context.get(owner(call));
    remember(call, guess.used);
    call.read = "guessed";
    if (!logged.session) return;
    logged.session = call.session;
    logged.moved = true;
    found.set(logged.key, logged);
  }
  // These two keep a wrong guess from ever leaving a call, or a later reading, without its counterpart.
  /** For an answered call without a reading: takes one that was guessed to be another's. An answered other then needs one in turn. */
  function claim(call: Call, tried = new Set<Call>()): boolean {
    tried.add(call);
    const mine = guesses.find((g) => g.could.includes(call) && !tried.has(g.call) && (g.call.state !== "answered" || claim(g.call, tried)));
    if (mine) give(mine, call);
    return !!mine;
  }
  /** For a reading that finds no call waiting: moves this one's guessed reading to another call that may have had it. */
  function free(call: Call, tried = new Set<Call>()): boolean {
    tried.add(call);
    const guess = guesses.find((g) => g.call === call);
    const other = guess?.could.find((c) => !tried.has(c) && (!c.read || free(c, tried)));
    if (guess && other) give(guess, other);
    return !!other;
  }

  function end(call: Call | undefined, state: "answered" | "failed") {
    if (call?.state !== "open") return;
    call.state = state;
    if (state === "answered" && !call.read) claim(call);
  }
  /** The latest call of this turn, unless its session has gone on to another. */
  function current(turn: string) {
    const call = latest.get(sessions.get(turn) ?? turn);
    return call?.turn === turn ? call : undefined;
  }

  function start(turn: string) {
    if (!sessions.has(turn)) {
      // A retry the log doesn't tie to its turn: clear when only one session is at work.
      const working = new Set([...active].map((id) => sessions.get(id)));
      const [only] = working;
      if (working.size === 1 && only) sessions.set(turn, only);
    }
    const call: Call = { turn, session: sessions.get(turn), state: "open" };
    // The one before it was almost always answered. When it wasn't, the reading it claims only leaves a call open too long.
    end(latest.get(owner(call)), "answered");
    latest.set(owner(call), call);
  }

  function reading(line: string) {
    const match = entry.exec(line);
    const names = match && new Map([...match[2].matchAll(/(\w+): "([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const at = match ? Date.parse(match[1]) : NaN;
    const [used, max, input, output, read, write] = match ? match.slice(3).map(Number) : [];
    const counts = usageCounts({ inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheCreationTokens: write });
    if (!match || !counts || counts.total !== used || !Number.isSafeInteger(max) || max < used || !(at <= now()) || names?.get("loop") !== "local_loop") {
      unread = true;
      return;
    }
    // What the host logs for a call that failed.
    if (!counts.total) return;
    const named = names.get("modelName") ?? "";
    const model = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(named) ? copy(named) : "Unknown";
    // Two calls can end in the same millisecond with the same counts. The log always has them in the same order.
    if (same.at !== at) {
      same.at = at;
      same.keys.clear();
    }
    const counted = [CURSOR_LOG, at, input, output, read, write, model].join(":");
    const nth = same.keys.get(counted) ?? 0;
    same.keys.set(counted, nth + 1);
    const { cacheRead, cacheWrite } = counts;
    const logged: LoggedCall = { key: counted + ":" + nth, model, at, input: counts.input, output, cacheRead, cacheWrite };
    found.set(logged.key, logged);

    const size = (call: Call) => context.get(owner(call)) ?? FIRST_CONTEXT;
    const open = [...latest.values()].filter((call) => call.state === "open").sort((a, b) => Math.abs(input - size(a)) - Math.abs(input - size(b)));
    const call = open.find((c) => !c.read) ?? open.find((c) => free(c));
    if (!call) {
      logged.stray = true;
      return;
    }
    // A call whose reading was a guess may still be waiting for its own.
    const could = open.filter((c) => c.read !== "sure");
    if (could.every((c) => c.session)) logged.session = call.session;
    call.read = "sure";
    if (could.length > 1) {
      logged.shared = could.flatMap((c) => c.session ?? []);
      guesses = [...guesses, { logged, used, call, could, before: context.get(owner(call)) }].slice(-GUESSES);
      call.read = "guessed";
    }
    remember(call, used);
  }

  function line(text: string) {
    if (READING.test(text)) return reading(text);
    const turn = find(CALL, text);
    if (turn) return start(first(turn));
    if (text.startsWith("agent-host-daemon: process title ")) {
      // The host started again: nothing it was doing goes on.
      active.clear();
      for (const call of latest.values()) end(call, "failed");
    } else if (STARTED.test(text)) {
      const session = find(SESSION, text);
      const id = find(TURN, text);
      if (!session || !id) return;
      if (/\bruntime"?: ?"managed-local"/.test(text)) {
        sessions.set(id, session);
        active.add(id);
      } else elsewhere.add(session);
    } else if (TRIED.test(text)) {
      const id = find(REQUEST, text);
      const from = find(ORIGINAL, text) ?? id;
      if (!id || !from) return;
      if (text.includes("Retrying attempt")) {
        end(current(first(from)), "failed");
        if (id !== from) original.set(id, first(from));
      } else if (/Request successful|Error not retryable/.test(text)) {
        active.delete(first(from));
        end(current(first(from)), text.includes("Request successful") ? "answered" : "failed");
      }
    }
  }
  return {
    line,
    take() {
      const calls = [...found.values()];
      found.clear();
      return calls;
    },
    elsewhere: elsewhere as ReadonlySet<string>,
    unread: () => unread,
  };
}

/** What the log showed to be missing, and which sessions' calls were mixed. Kept, since the log itself may go. */
interface Saved {
  version: 1;
  /** There were readings that aren't counted and that no session is known for. */
  unread: boolean;
  /** Sessions with calls that aren't counted. */
  incomplete: string[];
  shared: string[];
}
function savedState(path: string): Saved {
  const read = readJsonFile(path);
  const value = read.state === "ok" ? (read.value as Saved) : undefined;
  const ids = (list: unknown) => Array.isArray(list) && list.every((id) => typeof id === "string");
  if (value?.version === 1 && typeof value.unread === "boolean" && ids(value.incomplete) && ids(value.shared)) return value;
  return { version: 1, unread: false, incomplete: [], shared: [] };
}

const CHUNK = 8 * 1024 * 1024;
/** One look reads at most this much, and the next goes on from there. */
const CHUNKS_PER_LOOK = 4;
const MARK = 256;
const UNPLACED = CURSOR_LOG + ":unplaced";

/**
 * Keeps the ledger up to date with the log, from its beginning. Recorded calls stay when the log is cleared or replaced.
 * `tick` returns how many rows changed.
 */
export function cursorLogUsage(db: Db, { home = config.grokHome, stateFile = join(config.dataDir, "cursor-log.json") } = {}): HostLog & { tick(): number } {
  const dir = join(home, "agent-host-daemon");
  const file = join(dir, "daemon.log");
  const saved = savedState(stateFile);
  const incomplete = new Set(saved.incomplete);
  const shared = new Set(saved.shared);
  let unread = saved.unread;
  const state = (): Saved => ({ version: 1, unread, incomplete: [...incomplete].sort(), shared: [...shared].sort() });
  let kept = JSON.stringify(state());
  let parser = cursorLogParser();
  let log: { id: string; offset: number; mark: Buffer } | undefined;
  const waiting = new Map<string, LoggedCall>();
  const prefix = "grok-build:";
  const recorded = new Set(
    db
      .prepare(`SELECT DISTINCT session FROM events WHERE key GLOB '${CURSOR_LOG}:*' AND session GLOB '${prefix}*'`)
      .all()
      .map((row) => String(row.session).slice(prefix.length).toLowerCase()),
  );
  const byFile = db.prepare("SELECT 1 FROM events WHERE key GLOB ? LIMIT 1");
  const known = db.prepare("SELECT 1 FROM events WHERE key = ?");
  const insert = db.prepare(`INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write)
    VALUES (?, ?, '${CURSOR_AGENT}', ?, ?, ?, ?, 0, ?, ?) ON CONFLICT(key) DO NOTHING`);
  const move = db.prepare("UPDATE events SET session = ? WHERE key = ? AND session <> ?");
  const clearUnplaced = db.prepare(`DELETE FROM events WHERE session = '${UNPLACED}' AND key GLOB '${CURSOR_LOG}:*'`);

  /** The log's first and last bytes before `offset`: together they tell this log from another, or from itself written anew. */
  function markOf(fd: number, offset: number) {
    const size = Math.min(offset, MARK);
    const mark = Buffer.alloc(2 * size);
    readSync(fd, mark, 0, size, 0);
    readSync(fd, mark, size, size, offset - size);
    return mark;
  }

  function read() {
    if (!lstatSync(dir).isDirectory()) return;
    const st = lstatSync(file);
    if (!st.isFile() || st.nlink !== 1) return;
    const id = st.dev + ":" + st.ino;
    const fd = openSync(file, "r");
    try {
      const opened = fstatSync(fd);
      if (opened.dev + ":" + opened.ino !== id) return;
      if (log?.id !== id || !markOf(fd, log.offset).equals(log.mark)) {
        // The ledger's keys keep what a new log repeats from counting twice.
        parser = cursorLogParser();
        log = { id, offset: 0, mark: Buffer.alloc(0) };
      }
      for (let n = 0; n < CHUNKS_PER_LOOK && log.offset < opened.size; n++) {
        const buffer = Buffer.alloc(Math.min(opened.size - log.offset, CHUNK));
        if (readSync(fd, buffer, 0, buffer.length, log.offset) !== buffer.length) return;
        // The last line may still be being written. One longer than a chunk is passed over.
        const end = buffer.lastIndexOf(10) + 1;
        if (!end && buffer.length < CHUNK) return;
        for (const text of buffer.toString("utf8", 0, end).split(/\r?\n/)) parser.line(text);
        for (const call of parser.take()) waiting.set(call.key, call);
        for (const session of parser.elsewhere) incomplete.add(session);
        unread ||= parser.unread();
        log.offset += end || buffer.length;
        log.mark = markOf(fd, log.offset);
      }
    } finally {
      closeSync(fd);
    }
  }

  /** Inside the ledger's transaction, so what is missing is known by the time the rest is counted. */
  function save() {
    const text = JSON.stringify(state());
    if (text === kept) return;
    writeJsonFile(stateFile, state());
    kept = text;
  }

  const hasFile = (session: string) => !!byFile.get(`grok-native:${session}:*`);
  function record(call: LoggedCall, aliases: Map<string, string>) {
    const { key, session, model, at, input, output, cacheRead, cacheWrite } = call;
    if (call.stray) {
      // Known: it was counted before the beginning of the log was cut off.
      if (!known.get(key)) unread = true;
      return 0;
    }
    // A session's own usage file is its only source, when it has one.
    if (session && !call.shared && hasFile(session)) return 0;
    const could = call.shared ?? [];
    if (could.some(hasFile) || (!session && byFile.get("grok-native:*"))) {
      // That file may have this call already. If it doesn't, the others miss it.
      for (const id of could) if (!hasFile(id)) incomplete.add(id);
      if (!session) unread = true;
      return 0;
    }
    for (const id of could) shared.add(id);
    const owner = session ? prefix + (aliases.get(session) ?? session) : UNPLACED;
    const added = Number(insert.run(key, owner, model, at, input, output, cacheRead, cacheWrite).changes);
    return added || (call.moved ? Number(move.run(owner, key, owner).changes) : 0);
  }

  function store() {
    if (!waiting.size && JSON.stringify(state()) === kept) return 0;
    const aliases = grokBuildAliases(db);
    const changed = writeTransaction(db, () => {
      let n = 0;
      for (const call of waiting.values()) n += record(call, aliases);
      save();
      return n;
    });
    for (const { session } of waiting.values()) if (session) recorded.add(session);
    waiting.clear();
    return changed;
  }

  return {
    tick() {
      try {
        read();
      } catch {
        // Missing, busy or just replaced: the next look finds it.
      }
      try {
        const changed = store();
        recovered("cursor-log-usage", "[usage] Cursor's desktop usage is recorded again");
        return changed;
      } catch (error) {
        logOnce("cursor-log-usage", "[usage] couldn't record Cursor's desktop usage", error);
        return 0;
      }
    },
    sessions: () => new Map([...recorded].map((id) => [id, !unread && !incomplete.has(id)])),
    keeps: (session) => shared.has(session),
    replaced() {
      if (!clearUnplaced.run().changes) return;
      unread = true;
      save();
    },
  };
}
