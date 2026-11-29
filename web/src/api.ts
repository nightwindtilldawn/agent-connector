// The engine's API, as the page sees it. Shapes mirror src/queries.ts.
export type LiveState = "running" | "waiting" | "idle" | "closed";

export interface TokenTotals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  calls: number;
}

export interface Session {
  key: string;
  agent: string;
  sessionId: string;
  title: string | null;
  cwd: string | null;
  client: string | null;
  startedAt: number | null;
  updatedAt: number | null;
  state: LiveState;
  /** Words can be sent into it (a Claude Code session running the plugin). */
  reachable: boolean;
  /** The app that can be asked to show it, by name, as the engine words it; null when none can. */
  openIn?: string | null;
  model: string | null;
  tokens: TokenTotals;
}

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

export interface Question {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
}

export interface PendingRequest {
  id: string;
  agent: string;
  sessionId: string;
  kind: "permission" | "question" | "plan";
  cwd?: string;
  toolName: string;
  summary: string;
  detail?: string;
  questions: Question[];
  plan?: string;
  alwaysRule?: string;
  createdAt: number;
}

export type Decision =
  | { kind: "allow" }
  | { kind: "deny"; message?: string }
  | { kind: "always" }
  | { kind: "approve_plan"; acceptEdits?: boolean }
  | { kind: "keep_planning"; message?: string }
  | { kind: "answer"; answers: Record<string, { selected?: string[]; custom?: string }> };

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

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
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
  summary: (since?: number) => get<Summary>(since === undefined ? "/api/summary" : `/api/summary?since=${since}`),
  changes: (key: string) => get<TurnChanges[]>(`/api/sessions/${encodeURIComponent(key)}/changes`),
  conversation: (key: string) => get<ConversationItem[]>(`/api/sessions/${encodeURIComponent(key)}/conversation`),
  requests: () => get<PendingRequest[]>("/api/requests"),
  decide: (id: string, decision: Decision) => post<{ ok: true }>(`/api/requests/${id}/decision`, decision),
  reply: (key: string, text: string) => post<{ id: string }>(`/api/sessions/${encodeURIComponent(key)}/reply`, { text }),
  openInApp: (key: string) => post<{ ok: true }>(`/api/sessions/${encodeURIComponent(key)}/open`, {}),
  replyStatus: (key: string, id: string) => get<ReplyStatus>(`/api/sessions/${encodeURIComponent(key)}/reply/${id}`),
  hooks: () => get<Hooks>("/api/hooks"),
  integrations: () => get<Integrations>("/api/integrations"),
  quotas: () => get<QuotaReading[]>("/api/quotas"),
  refreshQuotas: () => post<QuotaReading[]>("/api/quotas/refresh", {}),
  setHook: (agent: "claude" | "codex", enabled: boolean) => post<Hooks>(`/api/hooks/${agent}`, { enabled }),
};

/** Calls `onChange` whenever the engine says something changed. */
export function subscribe(onChange: () => void): () => void {
  const source = new EventSource("/api/stream");
  source.addEventListener("change", onChange);
  return () => source.close();
}

/**
 * Each agent as the page shows it. `queuesWhileWorking`: words sent while it
 * works wait for the current turn to end (its plugin or queue holds them).
 */
export const AGENTS: Record<string, { name: string; short: string; color: string; queuesWhileWorking?: boolean }> = {
  claude: { name: "Claude Code", short: "Claude", color: "#d97757", queuesWhileWorking: true },
  codex: { name: "Codex", short: "Codex", color: "#10a37f", queuesWhileWorking: true },
  deepseek: { name: "DeepSeek Harness", short: "DeepSeek", color: "#4d6bfe", queuesWhileWorking: true },
  grok: { name: "Grok CLI", short: "Grok", color: "#9ca3af" },
  "grok-bot": { name: "Grok Bot", short: "Grok Bot", color: "#6b7280" },
};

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
