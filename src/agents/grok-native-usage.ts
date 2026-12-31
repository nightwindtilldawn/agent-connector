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
import { buildUsage } from "./grok-build-usage.ts";

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const UPDATE_METHODS = new Set(["session/update", "_x.ai/session/update"]);
const MAX_FILE = 32 * 1024 * 1024;
const hostRoots = (home = config.grokHome) => [join(home, "agent-host-daemon", "sessions"), join(home, "agent-host", "sessions")];

export type NativeBuildAvailability = "absent" | "measured" | "partial" | "unavailable";

export type NativeBuildRow = {
  key: string;
  session: string;
  model: string;
  at: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export type NativeBuildParse = { rows: NativeBuildRow[]; skipped: number; complete: boolean };

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function endedAt(value: unknown) {
  if (typeof value !== "string") return;
  const ms = Date.parse(value.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(ms) ? ms : undefined;
}

function sessionFolder(path: string) {
  const folder = dirname(path);
  const id = basename(folder);
  return ID.test(id) ? { folder, id } : undefined;
}

function turnRows(sessionId: string, turnId: string, at: number, usage: NonNullable<ReturnType<typeof buildUsage>>) {
  return usage.rows.map((row, i) => ({
    key: `grok-native:${sessionId}:${turnId}:${row.model}:${i}`,
    session: `grok-acp:${sessionId}`,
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
  if (file.sessionId !== undefined && file.sessionId !== sessionId) return;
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
    if (params.sessionId !== undefined && params.sessionId !== sessionId) continue;
    const update = params.update ?? {};
    const named = update._meta?.modelId ?? params._meta?.modelId;
    if (typeof named === "string") model = named;
    if (update.sessionUpdate !== "turn_completed") continue;
    const at = typeof params._meta?.agentTimestampMs === "number" ? params._meta.agentTimestampMs : undefined;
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

function readCapped(path: string) {
  const st = statOrNull(path);
  if (!st?.isFile() || st.size > MAX_FILE) return;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return;
  }
}

function readUsageFile(folder: string, sessionId: string): NativeBuildParse | undefined {
  const path = join(folder, "usage.json");
  if (!statOrNull(path)?.isFile()) return;
  return nativeBuildTurns(readJson(path), sessionId);
}

function readTranscript(folder: string, sessionId: string): NativeBuildParse | undefined {
  const path = join(folder, "updates.jsonl");
  const text = readCapped(path);
  return text === undefined ? undefined : nativeTranscriptTurns(text, sessionId);
}

/** Measure one host-native folder. CLI session folders are never passed here. */
export function readNativeSession(folder: string, sessionId: string): NativeBuildParse | undefined {
  const usage = readUsageFile(folder, sessionId);
  if (usage) return usage;
  if (statOrNull(join(folder, "usage.json"))?.isFile()) return;
  return readTranscript(folder, sessionId);
}

function sessionState(parsed: NativeBuildParse | undefined): "measured" | "partial" | "unavailable" {
  if (!parsed) return "unavailable";
  if (!parsed.complete) return parsed.rows.length ? "partial" : "unavailable";
  return "measured";
}

function listMeta(home: string) {
  const folders: string[] = [];
  for (const root of hostRoots(home)) {
    try {
      folders.push(...findFiles(root, (name) => name === "meta.json", 2));
    } catch {
      throw new Error("unreadable");
    }
  }
  return folders;
}

export function nativeBuildAvailability(home = config.grokHome): NativeBuildAvailability {
  let sessions = 0,
    measured = 0,
    partial = 0;
  let folders: string[] = [];
  try {
    folders = listMeta(home);
  } catch {
    return "unavailable";
  }
  const seen = new Set<string>();
  for (const meta of folders) {
    const loc = sessionFolder(meta);
    if (!loc || seen.has(loc.id)) continue;
    seen.add(loc.id);
    sessions++;
    const state = sessionState(readNativeSession(loc.folder, loc.id));
    if (state === "measured") measured++;
    else if (state === "partial") partial++;
  }
  if (!sessions) return "absent";
  if (partial || (measured && measured !== sessions)) return "partial";
  if (!measured) return "unavailable";
  return "measured";
}

export function cursorAvailability(home = config.grokHome) {
  const native = nativeBuildAvailability(home);
  return native === "unavailable" || native === "partial" ? ({ "grok-acp": native } as const) : undefined;
}

function listNamed(home: string, name: string) {
  const files: string[] = [];
  for (const root of hostRoots(home)) {
    try {
      files.push(...findFiles(root, (file) => file === name, 2));
    } catch {
      return;
    }
  }
  return files;
}

export function importNativeBuildUsage(ledger: Db, seen: Map<string, string>, home = config.grokHome): number {
  const usageFiles = listNamed(home, "usage.json") ?? [];
  const transcripts = listNamed(home, "updates.jsonl") ?? [];
  const folders = new Map<string, { folder: string; id: string; stampPath: string }>();
  for (const path of [...usageFiles, ...transcripts]) {
    const loc = sessionFolder(path);
    if (!loc || folders.has(loc.id)) continue;
    const usage = join(loc.folder, "usage.json");
    folders.set(loc.id, { folder: loc.folder, id: loc.id, stampPath: statOrNull(usage)?.isFile() ? usage : join(loc.folder, "updates.jsonl") });
  }
  const write = ledger.prepare(`
    INSERT OR REPLACE INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write)
    VALUES (?, ?, 'grok-acp', ?, ?, ?, ?, ?, ?, ?)`);
  const clear = ledger.prepare("DELETE FROM events WHERE key GLOB ?");
  let written = 0;
  for (const loc of folders.values()) {
    const st = statOrNull(loc.stampPath);
    if (!st?.isFile()) continue;
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (seen.get(loc.stampPath) === stamp) continue;
    const parsed = readNativeSession(loc.folder, loc.id);
    if (!parsed) continue;
    if (!parsed.rows.length && parsed.skipped) continue;
    ledger.exec("BEGIN");
    try {
      if (parsed.complete) clear.run(`grok-native:${loc.id}:*`);
      for (const row of parsed.rows) {
        write.run(row.key, row.session, row.model, row.at, row.input, row.output, row.reasoning, row.cacheRead, row.cacheWrite);
        written++;
      }
      ledger.exec("COMMIT");
    } catch {
      ledger.exec("ROLLBACK");
      continue;
    }
    seen.set(loc.stampPath, stamp);
  }
  return written;
}
