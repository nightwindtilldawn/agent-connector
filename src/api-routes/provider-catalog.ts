// Display and input contract only. No endpoint, credential, tariff or launcher.
export const apiProviders = [
  { id: "openai-api", name: "OpenAI", agent: "codex" },
  { id: "deepseek-api", name: "DeepSeek", agent: "deepseek" },
  { id: "xai-api", name: "Grok (xAI)", agent: "grok" },
  { id: "gemini-api", name: "Gemini", agent: "gemini" },
] as const;
export const setupProviders = [...apiProviders, { id: "claude-agent", name: "Anthropic", agent: "claude" }] as const;
export type SetupProvider = (typeof setupProviders)[number]["id"];
export function validInferenceKey(id: SetupProvider, key: unknown): key is string {
  if (id === "claude-agent") return typeof key === "string" && key.startsWith("sk-ant-") && /^sk-ant-(?!admin|oat|ort|sid)[!-~]{8,4089}$/i.test(key);
  return validSetupKey(key);
}
export type OpenClaude = { action: "open-claude"; revision: string; project?: string; admin?: string };
export type ApiProvider = (typeof apiProviders)[number]["id"];
export type PreviewCommand = { revision: string } & (
  | { action: "prompt"; text: string }
  | { action: "select"; id: string }
  | { action: "new"; model: string }
  | { action: "pause" | "resume" | "continue" | "cancel" }
);
export interface PreviewView {
  declined?: boolean;
  supervised?: { reporting: boolean; project?: string; rehearsal: boolean };
  provider: ApiProvider;
  revision: string;
  id: string;
  model: string;
  sessions: { id: string; title: string }[];
  turns: {
    prompt: string;
    text: string;
    status: string;
    measurement?: { model: string; input: number; output: number; cached?: number; reasoning?: number; micros: number; provisional: boolean };
  }[];
  running: boolean;
  status: string;
  notice?: string;
  canContinue: boolean;
  blocked: boolean;
  exhausted: boolean;
  ownerPaused: boolean;
  discrepancy: boolean;
  monthlyCents: number;
  taskCents: number;
  stopCents: number;
  reservedCents: number;
  estimatedMicros: number;
  budgetCents: number;
  reportedCents: number | null;
  reportStatus: string;
  through: number | null;
}
export type OpenGPT = { action: "open-gpt"; revision: string; project?: string; admin?: string };
export interface GPTApproval {
  nonce: string;
  model: string;
  prompt: string;
  history: number;
  max: number;
  reservedCents: number;
  ceiling: number;
  stopCents: number;
  project?: string;
}
export interface ApiLimits {
  monthlyCents: number;
  taskCents: number;
  stopPercent: number;
}
export interface ApiSetupView extends ApiLimits {
  provider: SetupProvider;
  revision: string;
  saved: boolean;
  sampleBudget: boolean;
}
export type ApiSetupAction = { provider: SetupProvider; revision: string } & (({ action: "save"; key?: string } & ApiLimits) | { action: "remove" });
export function validLimits({ monthlyCents, taskCents, stopPercent }: ApiLimits) {
  return (
    [monthlyCents, taskCents, stopPercent].every(Number.isSafeInteger) &&
    monthlyCents >= 0 &&
    monthlyCents <= 999_999_999_999 &&
    taskCents >= 0 &&
    taskCents <= monthlyCents &&
    (taskCents > 0 || monthlyCents === 0) &&
    stopPercent >= 1 &&
    stopPercent <= 99
  );
}
export function validSetupKey(key: unknown): key is string {
  // Never claim provider verification from a prefix. Reject known non-inference credentials.
  return typeof key === "string" && /^[!-~]{8,4096}$/.test(key) && !/^(sk-ant-|sk-admin-|https?:\/\/)/i.test(key);
}

/** A key that only reads usage (usage-key.ts), for the private window alone. It never holds the key itself. */
export interface UsageKeyView {
  source: string;
  revision: string;
  saved: boolean;
}
export type UsageKeyAction = { source: string; revision: string } & ({ action: "save"; key: string } | { action: "remove" });

/** Only this projection crosses into the desktop Workbench. */
export interface LedgerSummary {
  month: string;
  daily: { day: string; micros: number }[];
  recent: {
    at: number;
    disputed: boolean;
    held: number | null;
    confirmed: number | null;
    micros: number | null;
    input: number | null;
    output: number | null;
  }[];
  blocked: boolean;
  ownerPaused: boolean;
  confirmed: number;
  estimated: number;
  reserved: number;
  counted: number;
  reported: number | null;
  paid: number | null;
  included: number | null;
}
export interface Spending {
  id: SetupProvider;
  limits: (ApiLimits & { saved: boolean }) | null | "unavailable";
  ledger?: LedgerSummary | null | "unavailable";
}
