// Live state of sessions. Claude Code keeps a registry of running sessions in
// ~/.claude/sessions/<pid>.json with a status of busy, waiting or idle; a
// session whose process is gone is closed. Agents without a registry are
// judged by how recently their transcript moved.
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

export function claudeProcesses(): Map<string, ClaudeProcess> {
  const out = new Map<string, ClaudeProcess>();
  const dir = join(config.claudeHome, "sessions");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return out;
  }
  for (const name of names) {
    try {
      const v = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (typeof v.sessionId !== "string" || typeof v.pid !== "number" || !alive(v.pid)) continue;
      const status: LiveState = v.status === "busy" ? "running" : v.status === "waiting" ? "waiting" : "idle";
      out.set(v.sessionId, { pid: v.pid, sessionId: v.sessionId, status, name: v.name, cwd: v.cwd });
    } catch {
      // a registry file being rewritten: read it next time
    }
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
