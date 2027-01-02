// Host-native Grok Build sessions may write usage.json beside meta.json.
// Current Cursor daemon stores keep conversation in encrypted sqlite blobs;
// those files are never opened. The CLI reader owns ~/.grok/sessions and
// never discovers daemon folders, so a daemon updates.jsonl is read here
// only when usage.json is absent. usage.json wins when both exist.
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { config } from "../config.ts";
import type { Db } from "../db.ts";
import { findFiles, statOrNull } from "../files.ts";
import { CURSOR_LOG } from "../grok-usage.ts";
import { buildUsage } from "./grok-build-usage.ts";
import { grokBuildAliases } from "./grok-build.ts";

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const UPDATE_METHODS = new Set(["session/update", "_x.ai/session/update"]);
const MAX_FILE = 32 * 1024 * 1024;
const hostRoots = (home = config.grokHome) => [join(home, "agent-host-daemon", "sessions"), join(home, "agent-host", "sessions")];

export type NativeBuildAvailability = "absent" | "measured" | "partial" | "unavailable";

export type NativeBuildRow = {
  key: string;
  model: string;
  at: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export type NativeBuildParse = { rows: NativeBuildRow[]; skipped: number; complete: boolean };

function endedAt(value: unknown) {
  if (typeof value !== "string") return;
  const ms = Date.parse(value.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(ms) ? ms : undefined;
}

function sessionFolder(path: string) {
  const folder = dirname(path);
  const id = basename(folder).toLowerCase();
  return ID.test(id) ? { folder, id } : undefined;
}

function turnRows(sessionId: string, turnId: string, at: number, usage: NonNullable<ReturnType<typeof buildUsage>>) {
  return usage.rows.map((row, i) => ({
    key: `grok-native:${sessionId}:${turnId}:${row.model}:${i}`,
    model: row.model,
    at,
    input: row.input,
    output: row.output,
    reasoning: row.reasoning,
    cacheRead: row.cacheRead,
    cacheWrite: row.cacheWrite,
  }));
}

export function nativeBuildTurns(raw: unknown, sessionId: string): NativeBuildParse | undefined {
  if (!raw || typeof raw !== "object") return;
  const file = raw as { sessionId?: unknown; turns?: unknown };
  if (file.sessionId !== undefined && (typeof file.sessionId !== "string" || file.sessionId.toLowerCase() !== sessionId)) return;
  if (!Array.isArray(file.turns) || file.turns.length > 10_000) return;
  const rows: NativeBuildRow[] = [];
  let skipped = 0;
  for (const [index, turn] of file.turns.entries()) {
    if (!turn || typeof turn !== "object") {
      skipped++;
      continue;
    }
    const at = endedAt((turn as { endedAt?: unknown }).endedAt);
    const selected =
      typeof (turn as { primaryModelId?: unknown }).primaryModelId === "string" ? String((turn as { primaryModelId: string }).primaryModelId) : "Unknown";
    const usage = at === undefined ? undefined : buildUsage(turn, selected);
    if (at === undefined || !usage) {
      skipped++;
      continue;
    }
    const turnId =
      typeof (turn as { turnId?: unknown }).turnId === "string" && (turn as { turnId: string }).turnId
        ? (turn as { turnId: string }).turnId
        : String((turn as { turnNumber?: unknown }).turnNumber ?? index + 1);
    rows.push(...turnRows(sessionId, turnId, at, usage));
  }
  return { rows, skipped, complete: skipped === 0 };
}

export function nativeTranscriptTurns(text: string, sessionId: string): NativeBuildParse {
  const rows: NativeBuildRow[] = [];
  let skipped = 0;
  let model = "Unknown";
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let value: any;
    try {
      value = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!UPDATE_METHODS.has(value?.method)) continue;
    const params = value.params ?? {};
    if (params.sessionId !== undefined && (typeof params.sessionId !== "string" || params.sessionId.toLowerCase() !== sessionId)) {
      skipped++;
      continue;
    }
    const update = params.update ?? {};
    const named = update._meta?.modelId ?? params._meta?.modelId;
    if (typeof named === "string") model = named;
    if (update.sessionUpdate !== "turn_completed") continue;
    const at = Number.isSafeInteger(params._meta?.agentTimestampMs) && params._meta.agentTimestampMs > 0 ? params._meta.agentTimestampMs : undefined;
    const usage = at === undefined ? undefined : buildUsage(update.usage, model);
    if (at === undefined || !usage) {
      skipped++;
      continue;
    }
    const turnId = typeof params._meta?.eventId === "string" && params._meta.eventId ? params._meta.eventId : `t${rows.length + skipped}`;
    rows.push(...turnRows(sessionId, turnId, at, usage));
  }
  return { rows, skipped, complete: skipped === 0 };
}

// Both the report and importer choose the same file even while a session is
// moving between the two host roots. Never merge two copies of one turn.
function sources(home: string) {
  const result = new Map<string, string>();
  const rank = (file: string) => (file.endsWith("usage.json") ? 2 : file.endsWith("updates.jsonl") ? 1 : 0);
  for (const root of hostRoots(home)) {
    for (const file of findFiles(root, (name) => name === "meta.json" || name === "usage.json" || name === "updates.jsonl", 2)) {
      const loc = sessionFolder(file);
      if (!loc) continue;
      const previous = result.get(loc.id);
      if (!previous || rank(file) > rank(previous)) result.set(loc.id, file);
    }
  }
  return result;
}

function readMeasurement(file: string, id: string) {
  try {
    const text = readFileSync(file, "utf8");
    return file.endsWith("usage.json") ? nativeBuildTurns(JSON.parse(text), id) : nativeTranscriptTurns(text, id);
  } catch {
    return;
  }
}

type Reading = { stamp: string; state: NativeBuildAvailability };
export type NativeReadings = Map<string, Reading>;

/** What was counted from the host's own log (grok-token-ring.ts). */
export interface HostLog {
  /** The sessions with counted calls, and whether all their calls are. */
  sessions(): ReadonlyMap<string, boolean>;
  /** This session's calls were mixed with another's, so its file could repeat what the log gave under the other one. */
  keeps(session: string): boolean;
  /** Called inside the ledger's transaction when a session's own file takes over from the log. */
  replaced(): void;
}

// Keep only file stamps and coverage between polls, never transcript contents.
function scan(
  home: string,
  seen: NativeReadings,
  log?: HostLog,
  store?: (id: string, rows: NativeBuildRow[], complete: boolean, file: string) => void,
): NativeBuildAvailability {
  const files = sources(home);
  for (const id of seen.keys()) if (!files.has(id)) seen.delete(id);
  let measured = false,
    missing = false;
  const logged = log?.sessions() ?? new Map<string, boolean>();
  const note = (id: string, state: NativeBuildAvailability) => {
    const known = state === "unavailable" && logged.has(id) ? (logged.get(id) ? "measured" : "partial") : state;
    if (known !== "unavailable") measured = true;
    if (known !== "measured") missing = true;
  };
  for (const [id, file] of files) {
    const st = file.endsWith("meta.json") ? undefined : statOrNull(file);
    if (!st?.isFile() || !st.size || st.size > MAX_FILE || log?.keeps(id)) {
      seen.delete(id);
      note(id, "unavailable");
      continue;
    }
    const stamp = [file, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":");
    let reading = seen.get(id);
    if (reading?.stamp !== stamp) {
      const parsed = readMeasurement(file, id);
      const state = !parsed?.rows.length ? "unavailable" : parsed.complete ? "measured" : "partial";
      if (parsed?.rows.length) {
        try {
          store?.(id, parsed.rows, parsed.complete, file);
        } catch {
          seen.delete(id);
          note(id, "unavailable");
          continue;
        }
      }
      reading = { stamp, state };
      seen.set(id, reading);
    }
    note(id, reading.state);
  }
  // What was counted of a session stays when its folder is deleted, and so does what it lacks.
  for (const id of logged.keys()) if (!files.has(id)) note(id, "unavailable");
  return missing ? (measured ? "partial" : "unavailable") : measured ? "measured" : "absent";
}

export function nativeBuildAvailability(home = config.grokHome) {
  return scan(home, new Map());
}

export function cursorAvailability(native = nativeBuildAvailability()) {
  return native === "unavailable" || native === "partial" ? ({ "grok-acp": native } as const) : undefined;
}

export function importNativeBuildUsage(ledger: Db, seen: NativeReadings, home = config.grokHome, log?: HostLog) {
  const write = ledger.prepare(`
    INSERT OR REPLACE INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write)
    VALUES (?, ?, 'grok-acp', ?, ?, ?, ?, ?, ?, ?)`);
  const clear = ledger.prepare("DELETE FROM events WHERE key GLOB ?");
  const previous = ledger.prepare("SELECT key FROM events WHERE key GLOB ?");
  // A session has one source. Its own file, once complete, replaces what the host's log gave.
  const fromLog = ledger.prepare(`SELECT 1 FROM events WHERE session = ? AND key GLOB '${CURSOR_LOG}:*' LIMIT 1`);
  const clearLog = ledger.prepare(`DELETE FROM events WHERE session = ? AND key GLOB '${CURSOR_LOG}:*'`);
  let written = 0;
  // Only the daemon's own folder identifies a discovered chat. Keep Cursor as
  // the reporting agent and never attach an external turn to a managed session.
  let existing: Map<string, string> | undefined;
  const daemonKey = (id: string) => {
    existing ??= grokBuildAliases(ledger);
    return `grok-build:${existing.get(id) ?? id}`;
  };
  const sessionKey = (id: string, file: string) => (dirname(dirname(file)) === hostRoots(home)[0] ? daemonKey(id) : `grok-native:${id}`);
  const availability = scan(home, seen, log, (id, rows, complete, file) => {
    const pattern = `grok-native:${id}:*`;
    if (!complete) {
      if (fromLog.get(daemonKey(id))) return;
      // A partial rewrite can change the file format or model split. Keep
      // the last good snapshot if replacing it would lose an earlier row.
      const keys = new Set(rows.map((r) => r.key));
      if (previous.all(pattern).some((row) => !keys.has(String(row.key)))) return;
    }
    ledger.exec("BEGIN");
    try {
      const session = sessionKey(id, file);
      clear.run(pattern);
      clearLog.run(daemonKey(id));
      log?.replaced();
      for (const row of rows) {
        write.run(row.key, session, row.model, row.at, row.input, row.output, row.reasoning, row.cacheRead, row.cacheWrite);
      }
      ledger.exec("COMMIT");
      written += rows.length;
    } catch (error) {
      ledger.exec("ROLLBACK");
      throw error;
    }
  });
  return { written, availability };
}
