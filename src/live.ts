// Live state of sessions. Claude Code keeps a registry of running sessions in
// ~/.claude/sessions/<pid>.json with a status of busy, waiting or idle; a
// session whose process is gone is closed. Agents without a registry are
// judged by how recently their transcript moved.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import type { LiveState } from "./api-types.ts";
export type { LiveState } from "./api-types.ts";
import { codexTurnOpen } from "./agents/codex.ts";
import { grokOpenSessions, grokTurnOpen } from "./agents/grok.ts";
import { deepseekTurnOpen } from "./agents/deepseek.ts";

// Which Grok CLI sessions are open, read at most once a second.
let grokOpen = { at: 0, ids: new Set<string>() };
export function openGrokSessions(): Set<string> {
  if (Date.now() - grokOpen.at > 1000) grokOpen = { at: Date.now(), ids: grokOpenSessions() };
  return grokOpen.ids;
}

export interface ClaudeProcess {
  pid: number;
  sessionId: string;
  status: LiveState;
  name?: string;
  cwd?: string;
}

/** Whether a process with this id is running. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM"; // exists, owned by someone else
  }
}

// Windows reuses process ids, and a Claude Code that didn't exit cleanly leaves
// its registry file behind, so a live pid alone can belong to some other
// program. The registry records the process's start time (a FILETIME,
// `procStart`); it must match the running process's. A pid's start time can't
// change while it lives, so each is looked up once and forgotten when it dies.
const startTimes = new Map<number, string | null>();

/** Start times (FILETIME, as text) of these pids; null where Windows won't say (another user's process). */
export function lookUpStartTimes(pids: number[]): Map<number, string | null> {
  const out = new Map<number, string | null>(pids.map((p) => [p, null]));
  if (process.platform !== "win32" || pids.length === 0) return out;
  const script = `foreach($i in ${pids.join(",")}){try{$p=Get-Process -Id $i -ErrorAction Stop;"$i $($p.StartTime.ToFileTimeUtc())"}catch{}}`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 5000 });
  for (const line of (r.stdout ?? "").split(/\r?\n/)) {
    const m = /^(\d+) (\d+)$/.exec(line.trim());
    if (m) out.set(Number(m[1]), m[2]);
  }
  return out;
}

/** Whether a FILETIME the registry recorded is this running process's start (within a second). */
export function sameStart(recorded: unknown, actual: string | null | undefined): boolean {
  if (typeof recorded !== "string" || !/^\d+$/.test(recorded)) return true; // older registry: nothing to compare
  if (!actual) return false;
  const gap = BigInt(recorded) - BigInt(actual);
  return gap < 10_000_000n && gap > -10_000_000n;
}

export function claudeProcesses(lookUp = lookUpStartTimes): Map<string, ClaudeProcess> {
  const out = new Map<string, ClaudeProcess>();
  const dir = join(config.claudeHome, "sessions");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return out;
  }
  const entries: any[] = [];
  for (const name of names) {
    try {
      const v = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (typeof v.sessionId === "string" && typeof v.pid === "number" && alive(v.pid)) entries.push(v);
    } catch {
      // a registry file being rewritten: read it next time
    }
  }
  const living = new Set(entries.map((v) => v.pid as number));
  for (const pid of startTimes.keys()) if (!living.has(pid)) startTimes.delete(pid);
  const unknown = entries.filter((v) => typeof v.procStart === "string" && !startTimes.has(v.pid)).map((v) => v.pid as number);
  if (unknown.length) for (const [pid, at] of lookUp(unknown)) startTimes.set(pid, at);
  for (const v of entries) {
    if (!sameStart(v.procStart, startTimes.get(v.pid))) continue; // the pid now belongs to another program
    const status: LiveState = v.status === "busy" ? "running" : v.status === "waiting" ? "waiting" : "idle";
    out.set(v.sessionId, { pid: v.pid, sessionId: v.sessionId, status, name: v.name, cwd: v.cwd });
  }
  return out;
}

/** Transcript activity this recent counts as running, for agents without a registry. */
export const RECENT_MS = 2 * 60 * 1000;

export function stateFor(agent: string, sessionId: string, updatedAt: number | null, claude: Map<string, ClaudeProcess>, file?: string | null): LiveState {
  if (agent === "claude") return claude.get(sessionId)?.status ?? "closed";
  // Grok CLI lists its open sessions; a turn runs from the prompt to turn_completed.
  if (agent === "grok") {
    if (!openGrokSessions().has(sessionId)) return "closed";
    return file && grokTurnOpen(file) ? "running" : "idle";
  }
  // DeepSeek Harness marks turns too; a cold (compressed) session runs nothing.
  if (agent === "deepseek" && file) {
    return deepseekTurnOpen(file) && updatedAt && Date.now() - updatedAt < 30 * 60_000 ? "running" : "closed";
  }
  // Codex says when a turn starts and ends; a turn open for hours was cut off.
  if (agent === "codex" && file) {
    const open = codexTurnOpen(file);
    if (open !== null) return open && updatedAt && Date.now() - updatedAt < 30 * 60_000 ? "running" : "closed";
  }
  return updatedAt && Date.now() - updatedAt < RECENT_MS ? "running" : "closed";
}
