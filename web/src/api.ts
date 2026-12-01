import type { Decision, RequestView as PendingRequest, SessionView as Session, TokenTotals } from "../../src/api-types.ts";
import type { Stats } from "./statsModel.ts";
export type { Decision, LiveState, Question, RequestView as PendingRequest, SessionView as Session, TokenTotals } from "../../src/api-types.ts";

export interface Summary {
  since: number;
  total: TokenTotals;
  byAgent: Array<{ agent: string } & TokenTotals>;
  byModel: Array<{ agent: string; model: string } & TokenTotals>;
}

/** One file a measured turn changed (workspace snapshots before and after it). */
export interface MeasuredFile {
  path: string;
  old?: string;
  status: "A" | "M" | "D" | "R";
  added?: number;
  removed?: number;
  binary: boolean;
  patch?: string;
  clipped?: boolean;
  /** Named by this turn's own tool calls (always true unless the folder was shared). */
  attributed: boolean;
}

/** What one turn changed, measured: complete, partial (late first look), or shared (another session in the folder). */
export interface TurnChanges {
  turnAt: number;
  endAt: number;
  status: "complete" | "partial" | "shared";
  note?: string;
  files: MeasuredFile[];
}

export interface ConversationItem {
  id: string;
  role: "user" | "assistant" | "tool";
  at?: number;
  text?: string;
  tool?: { name: string; input?: string };
}

export interface ReplyStatus {
  id: string;
  state: "waiting" | "taken" | "started" | "refused";
  reason?: string;
}

export interface QuotaWindow {
  id: string;
  name: string;
  short: string;
  usedPercent: number;
  resetAt: number | null;
  windowSeconds: number | null;
}

export interface QuotaReading {
  agent: string;
  account?: { label?: string; plan?: string };
  windows: QuotaWindow[];
  observedAt: number | null;
  source: string;
  notice?: string;
  error?: string;
  balances?: Array<{ id: string; label: string; amount: number; currency: string }>;
}

/** Each agent's approval hook, by agent. */
export type Hooks = Partial<Record<"claude" | "codex", HookStatus>>;

/** The plugins' states, read when Settings asks. */
export interface Integrations {
  /** Claude Code's reply plugin; null when Claude Code couldn't be asked. */
  claudePlugin: { installed: boolean | null; install: string };
  /** DeepSeek Harness's plugin: this version loaded, an older one, none, or no Harness on this PC. */
  deepseekPlugin: { state: "installed" | "outdated" | "off" | "no-harness"; file: string; install: string };
}

export interface HookStatus {
  /** Codex only: whether Codex will run the hook (it skips one the user hasn't trusted). */
  trust?: "trusted" | "untrusted" | "modified" | "unknown";
  installed: boolean;
  outdated: boolean;
  settings: string;
  error?: string;
}

export class ApiReadError extends Error {
  readonly status: number;
  constructor(path: string, status: number) {
    super(`${path}: ${status}`);
    this.status = status;
  }
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { signal });
  if (!res.ok) throw new ApiReadError(path, res.status);
  return res.json();
}

// Changes need this run's key; the server hands it only to its own page.
let token: Promise<string> | null = null;
const key = () => (token ??= get<{ token: string }>("/api/token").then((t) => t.token));

async function post<T>(path: string, body: unknown): Promise<T> {
  let res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-agent-connector": await key() },
    body: JSON.stringify(body),
  });
  if (res.status === 403) {
    token = null; // the engine restarted with a new key
    res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-connector": await key() },
      body: JSON.stringify(body),
    });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `${path}: ${res.status}`);
  return data;
}

export const api = {
  sessions: () => get<Session[]>("/api/sessions"),
  session: async (key: string, signal: AbortSignal): Promise<Session | null> => {
    const res = await fetch(`/api/sessions/${encodeURIComponent(key)}`, { signal });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Session lookup failed (${res.status})`);
    return res.json();
  },
  summary: (since?: number) => get<Summary>(since === undefined ? "/api/summary" : `/api/summary?since=${since}`),
  changes: (key: string) => get<TurnChanges[]>(`/api/sessions/${encodeURIComponent(key)}/changes`),
  /** Usage per period, session and model (Statistics): `edges` are the periods' bounds, increasing. */
  stats: (edges: number[], signal?: AbortSignal) => get<Stats>(`/api/stats?edges=${edges.join(",")}`, signal),
  conversation: (key: string, signal?: AbortSignal) => get<ConversationItem[]>(`/api/sessions/${encodeURIComponent(key)}/conversation`, signal),
  requests: () => get<PendingRequest[]>("/api/requests"),
  decide: (id: string, decision: Decision) => post<{ ok: true }>(`/api/requests/${id}/decision`, decision),
  reply: (key: string, text: string) => post<{ id: string }>(`/api/sessions/${encodeURIComponent(key)}/reply`, { text }),
  openInApp: (key: string) => post<{ ok: true }>(`/api/sessions/${encodeURIComponent(key)}/open`, {}),
  replyStatus: (key: string, id: string) => get<ReplyStatus>(`/api/sessions/${encodeURIComponent(key)}/reply/${id}`),
  /** Asks the session's agent to stop the turn it's running (only offered where `canStop`). */
  stop: (key: string) => post<{ id: string }>(`/api/v1/sessions/${encodeURIComponent(key)}/stop`, {}),
  stopStatus: (key: string, id: string) => get<StopStatus>(`/api/v1/sessions/${encodeURIComponent(key)}/stop/${id}`),
  hooks: () => get<Hooks>("/api/hooks"),
  integrations: () => get<Integrations>("/api/integrations"),
  quotas: () => get<QuotaReading[]>("/api/quotas"),
  refreshQuotas: () => post<QuotaReading[]>("/api/quotas/refresh", {}),
  setHook: (agent: "claude" | "codex", enabled: boolean) => post<Hooks>(`/api/hooks/${agent}`, { enabled }),
};

/** Calls `onChange` whenever the engine says something changed. */
export function subscribe(onChange: () => void): () => void {
  const source = new EventSource("/api/stream");
  source.addEventListener("open", onChange);
  source.addEventListener("change", onChange);
  return () => source.close();
}

/**
 * Each agent as the page shows it. `queuesWhileWorking`: words sent while it
 * works wait for the current turn to end (its plugin or queue holds them).
 * For Statistics: `chart`, its colour in charts (validated together with
 * statsModel's SPARE_COLORS; an agent without one takes a spare); `tokens:
 * false` when it reports no token counts at all; `statsNote`, anything
 * particular about how its figures are counted.
 */
export interface AgentInfo {
  name: string;
  short: string;
  color: string;
  queuesWhileWorking?: boolean;
  chart?: string;
  tokens?: false;
  statsNote?: string;
}
export const AGENTS: Record<string, AgentInfo> = {
  claude: {
    name: "Claude Code",
    short: "Claude",
    color: "#d97757",
    queuesWhileWorking: true,
    chart: "#d97757",
    statsNote: "A session's figures include its subagents.",
  },
  codex: { name: "Codex", short: "Codex", color: "#10a37f", queuesWhileWorking: true, chart: "#10a37f" },
  deepseek: { name: "DeepSeek Harness", short: "DeepSeek", color: "#4d6bfe", queuesWhileWorking: true, chart: "#4d6bfe" },
  // Grok's own grey reads as no colour in a chart: charts draw it in magenta.
  grok: { name: "Grok CLI", short: "Grok", color: "#9ca3af", chart: "#b5479b" },
  antigravity: {
    name: "Antigravity Desktop",
    short: "Antigravity",
    color: "#4285f4",
    statsNote: "Counted from Antigravity's own record of each response. Conversations kept in its older, encrypted format can't be read and aren't counted.",
  },
  "grok-bot": { name: "Grok Bot", short: "Grok Bot", color: "#6b7280", tokens: false },
};

export interface StopStatus {
  state: "waiting" | "stopped" | "refused";
  reason?: string;
  /** The agent now refuses messages from Agent Connector until the user acts in it; `note` says how. */
  holdsInput?: boolean;
  note?: string;
}

export function formatTokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
}

export function timeAgo(ms: number | null): string {
  if (!ms) return "";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function projectName(cwd: string | null): string {
  if (!cwd) return "No folder";
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}
