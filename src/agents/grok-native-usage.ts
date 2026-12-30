// Host-native Grok Build sessions may write usage.json beside meta.json.
// Current Cursor daemon stores keep conversation in encrypted sqlite blobs;
// those files are never opened. CLI folders that already have updates.jsonl
// stay with the CLI reader so the same turn is not counted twice.
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { config } from "../config.ts";
import type { Db } from "../db.ts";
import { findFiles, statOrNull } from "../files.ts";
import { buildUsage } from "./grok-build-usage.ts";

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sessionsRoot = (home = config.grokHome) => join(home, "agent-host-daemon", "sessions");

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

export type NativeBuildAvailability = "absent" | "measured" | "partial" | "unavailable";

export function nativeBuildTurns(raw: unknown, sessionId: string) {
  if (!raw || typeof raw !== "object") return;
  const file = raw as { sessionId?: unknown; turns?: unknown };
  if (file.sessionId !== undefined && file.sessionId !== sessionId) return;
  if (!Array.isArray(file.turns) || file.turns.length > 10_000) return;
  const rows: Array<{
    key: string;
    session: string;
    model: string;
    at: number;
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  }> = [];
  for (const [index, turn] of file.turns.entries()) {
    if (!turn || typeof turn !== "object") return;
    const at = endedAt((turn as { endedAt?: unknown }).endedAt);
    const selected =
      typeof (turn as { primaryModelId?: unknown }).primaryModelId === "string" ? String((turn as { primaryModelId: string }).primaryModelId) : "Unknown";
    const usage = at === undefined ? undefined : buildUsage(turn, selected);
    if (at === undefined || !usage) return;
    const turnId =
      typeof (turn as { turnId?: unknown }).turnId === "string" && (turn as { turnId: string }).turnId
        ? (turn as { turnId: string }).turnId
        : String((turn as { turnNumber?: unknown }).turnNumber ?? index + 1);
    for (const [i, row] of usage.rows.entries()) {
      rows.push({
        key: `grok-native:${sessionId}:${turnId}:${row.model}:${i}`,
        session: `grok-acp:${sessionId}`,
        model: row.model,
        at,
        input: row.input,
        output: row.output,
        reasoning: row.reasoning,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
      });
    }
  }
  return rows;
}

function readableUsage(folder: string, sessionId: string) {
  if (statOrNull(join(folder, "updates.jsonl"))) return;
  const path = join(folder, "usage.json");
  if (!statOrNull(path)?.isFile()) return;
  return nativeBuildTurns(readJson(path), sessionId);
}

export function nativeBuildAvailability(home = config.grokHome): NativeBuildAvailability {
  let sessions = 0,
    measured = 0;
  let folders: string[] = [];
  try {
    folders = findFiles(sessionsRoot(home), (name) => name === "meta.json", 2);
  } catch {
    return "unavailable";
  }
  for (const meta of folders) {
    const loc = sessionFolder(meta);
    if (!loc) continue;
    sessions++;
    if (readableUsage(loc.folder, loc.id)) measured++;
  }
  if (!sessions) return "absent";
  if (!measured) return "unavailable";
  return measured === sessions ? "measured" : "partial";
}

export function importNativeBuildUsage(ledger: Db, seen: Map<string, string>, home = config.grokHome): number {
  let files: string[] = [];
  try {
    files = findFiles(sessionsRoot(home), (name) => name === "usage.json", 2);
  } catch {
    return 0;
  }
  const write = ledger.prepare(`
    INSERT OR REPLACE INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write)
    VALUES (?, ?, 'grok-acp', ?, ?, ?, ?, ?, ?, ?)`);
  const clear = ledger.prepare("DELETE FROM events WHERE key GLOB ?");
  let written = 0;
  for (const path of files) {
    const loc = sessionFolder(path);
    if (!loc) continue;
    const st = statOrNull(path);
    if (!st?.isFile()) continue;
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (seen.get(path) === stamp) continue;
    const rows = readableUsage(loc.folder, loc.id);
    if (!rows) continue;
    ledger.exec("BEGIN");
    try {
      clear.run(`grok-native:${loc.id}:*`);
      for (const row of rows) {
        write.run(row.key, row.session, row.model, row.at, row.input, row.output, row.reasoning, row.cacheRead, row.cacheWrite);
        written++;
      }
      ledger.exec("COMMIT");
    } catch {
      ledger.exec("ROLLBACK");
      continue;
    }
    seen.set(path, stamp);
  }
  return written;
}
