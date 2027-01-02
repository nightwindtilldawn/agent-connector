// What the strip shows besides what's waiting (Stage 5): the sessions at work
// now, and how much of each plan's limits is spent. Plain functions of the
// data, tested with plain Node; strip.tsx draws them.
//
// Working: a session the engine calls running (Claude Code's registry says
// busy; other agents, a turn open in their log), and not already waiting,
// since waiting outranks it. Newest activity first. Only the title and the
// folder's name are shown, never what the agent is doing: the strip sits
// above other apps, even while screen sharing.
//
// Limits: one per agent, its fullest window (a product's share of a total
// doesn't count), in the top bar's agent order. Agents with only a balance
// (DeepSeek) or no reading are left out: they have no limit to run into.
import { AGENTS, importedGrok, projectName, type QuotaReading, type Session } from "./api.ts";

export interface WorkingRow {
  key: string;
  agent: string;
  title: string;
  /** The folder's name, when the title isn't already it. */
  folder: string | null;
}

export function workingRows(sessions: Session[], waitingKeys: Iterable<string>): WorkingRow[] {
  const waiting = new Set(waitingKeys);
  return sessions
    .filter((s) => s.state === "running" && !waiting.has(s.key))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((s) => {
      const folder = s.cwd ? projectName(s.cwd) : null;
      const title = s.title?.trim() || folder || "New session";
      return { key: s.key, agent: s.agent, title, folder: folder && folder !== title ? folder : null };
    });
}

/** Working rows shown at most; the rest are counted in the section's heading. */
export const MAX_WORKING_ROWS = 3;

// Label the source even when the accounts share an allowance.
const QUOTA_NAMES: Record<string, string> = { grok: "Grok CLI", "grok-bot": "SuperGrok · Bot", antigravity: "Antigravity" };
export const quotaName = (agent: string) => QUOTA_NAMES[agent] ?? AGENTS[agent]?.name ?? agent;

/** A CLI failure says nothing about the shared weekly reading. */
export function otherGrokStatus(readings: QuotaReading[]) {
  const statuses: string[] = [];
  for (const q of readings) {
    const name = q.agent === "grok" ? "CLI" : q.agent === "grok-bot" ? "Bot" : quotaName(q.agent);
    if (q.error) statuses.push(name + (q.renewalPending ? " renewal pending" : " refresh failed"));
    else if (q.lastUsedPercent != null) statuses.push(name + " stale");
  }
  return statuses.join(" · ");
}

export type LimitLevel = "low" | "mid" | "high";
export const limitLevel = (p: number): LimitLevel => (p >= 90 ? "high" : p >= 70 ? "mid" : "low");

/** "in 2h 5m", "in 3d 4h". */
export function resetsIn(at: number | null): string {
  if (!at) return "";
  const s = Math.max(0, Math.round((at - Date.now()) / 1000));
  if (s < 60) return "any moment";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return "in " + (d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`);
}

export interface LimitItem {
  agent: string;
  /** The window's short name: "5h", "Week". */
  short: string;
  /** Its full name, for the tooltip. */
  name: string;
  percent: number;
  level: LimitLevel;
  resetAt: number | null;
}

/** The order plan limits take, in the strip and in the top bar's rings; an agent not listed goes after, by name. */
const ORDER = ["claude", "codex", "grok-acp", "grok-build", "grok", "grok-bot", "deepseek", "antigravity"];
const rank = (agent: string) => (ORDER.includes(agent) ? ORDER.indexOf(agent) : ORDER.length);
export const byAgentOrder = (a: { agent: string }, b: { agent: string }) => rank(a.agent) - rank(b.agent) || a.agent.localeCompare(b.agent);

/** Closed transcripts and background quota refreshes don't indicate an open client.
 * Keep balance controls accessible even if the CLI has since closed. */
export function dashboardReadings(quotas: QuotaReading[], sessions: Pick<Session, "agent" | "state">[]) {
  const open = new Set(sessions.filter((s) => s.state !== "closed").map((s) => s.agent));
  const main: QuotaReading[] = [];
  const other: QuotaReading[] = [];
  for (const q of quotas) {
    const inactive = importedGrok(q.agent) && !open.has(q.agent) && !q.balances?.length && !q.pools?.length;
    (inactive ? other : main).push(q);
  }
  // Keep a route to the report even without a validated shared allowance.
  // A Bot or CLI reading alone cannot establish the Cursor account.
  if ((other.length || sessions.some((s) => s.agent === "grok-acp")) && !main.some((q) => q.agent === "grok-acp")) {
    main.push({
      agent: "grok-acp",
      windows: [],
      observedAt: null,
      source: "",
      notice: "Shared weekly allowance unavailable. Open Cursor usage for details.",
    });
  }
  return { main, other };
}

export function limitItems(quotas: QuotaReading[]): LimitItem[] {
  const out: LimitItem[] = [];
  for (const q of quotas) {
    const w = q.windows.filter((x) => !x.id.startsWith("product:")).sort((a, b) => b.usedPercent - a.usedPercent)[0];
    if (!w) continue;
    const percent = Math.round(Math.min(100, Math.max(0, w.usedPercent)));
    out.push({ agent: q.agent, short: w.short, name: w.name, percent, level: limitLevel(percent), resetAt: w.resetAt });
  }
  return out.sort(byAgentOrder);
}

/** The strip's extra height for these sections (working, finished, limits), so the waiting list knows how much room it has left. */
export function activityHeight(working: number, limits: boolean, finished = 0, sizes = { head: 26, row: 32, limits: 30 }): number {
  const section = (n: number) => (n > 0 ? sizes.head + Math.min(n, MAX_WORKING_ROWS) * sizes.row : 0);
  return section(working) + section(finished) + (limits ? sizes.limits : 0);
}
