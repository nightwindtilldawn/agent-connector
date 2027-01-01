// Only the supervised desktop IPC accepts keys or an owner-written question.
export const challengePrompt =
  "Design a resilient supply network. Choose a subset of five depots with (fixed cost, daily capacity): A (11, 45), B (8, 32), C (7, 28), D (6, 24), E (5, 20). Demand is 76 units per day. Capacity is divisible and must still cover demand if ANY one selected depot fails. Find every minimum-cost feasible subset, prove optimality without listing all 32 subsets, and compute the smallest integer demand above 76 at which the optimal cost changes. Then repeat the optimization if A and B can fail together in addition to any single failure. Verify each recommendation against the worst outage. Use a compact table and explain any infeasibility.";
export const validQuestion = (text: unknown): text is string =>
  typeof text === "string" &&
  text.length <= 800 &&
  text.trim().length > 0 &&
  !/[\p{Cs}\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replaceAll("\n", "")) &&
  text.split("\n").length <= 10 &&
  !/sk-ant-/i.test(text) &&
  text.trim() !== samples.hello &&
  text.trim() !== samples.analysis;
export const samples = {
  hello: "Say hello in one sentence.",
  analysis:
    "A town is comparing three years of flood protection. Plan A costs $30,000 upfront plus $3,000 each year and prevents $45,000 of damage per flood. Plan B costs $9,000 upfront plus $4,000 each year and prevents $27,000 per flood. Assume at most one flood per year with 40% annual probability and no discounting. Compare expected net benefits against doing nothing. Find the probability where the plans tie, recommend a plan, and explain one limitation. Show the math in under 100 words using plain text.",
  tool: "Use the sample tool with my permission.",
  followup: "Continue the previous conversation.",
  slow: "Stream a slow answer so I can cancel it.",
} as const;
export type Sample = keyof typeof samples;
export const validPrompt = (text: unknown): text is string =>
  typeof text === "string" && text.length <= 8000 && !!text.trim() && !/[\p{Cs}\p{Cc}]/u.test(text.replace(/[\n\t]/g, "")) && !/sk-ant-/i.test(text);
export interface ConversationView {
  supervised?: { workspace?: string; reporting: boolean; rehearsal: boolean };
  id: string;
  sessions: { id: string; title: string }[];
  maxOutput: number;
  canContinue: boolean;
  includedMicros: number | null;
  paidMicros: number | null;
  unknownMicros?: number | null;
  reportStatus?: string;
  through?: number | null;
  project: string;
  files: string[];
  monthlyCents: number;
}
export interface ClaudeView {
  available: true;
  conversation?: ConversationView;
  trial?: { saved: boolean; checked: boolean; used: boolean; workspace?: string; analysis?: string; analysisUnavailable?: true; challenge?: true };
  verificationIssue?: string;
  revision: string;
  account: string;
  enabled: boolean;
  ownerPaused: boolean;
  discrepancy: boolean;
  exhausted: boolean;
  blocked: boolean;
  status: "idle" | "running" | "approval" | "completed" | "partial" | "cancelled" | "failed";
  lastMeasurement?: { model: string; input: number; output: number; micros: number; provisional: boolean };
  turns: { prompt: string; text: string; status?: ClaudeView["status"]; measurement?: ClaudeView["lastMeasurement"] }[];
  resumable: boolean;
  approval?: { id: string; description: string; expires: number };
  notice?: string;
  estimatedMicros: number;
  reportedCents: number | null;
  budgetCents: number;
  reservedCents: number;
  stopCents: number;
  requests: number;
}
export type ClaudeAction = { revision: string } & (
  | { action: "prompt"; text: string }
  | { action: "select"; id: string }
  | { action: "continue" }
  | { action: "send"; sample: Sample }
  | { action: "decide"; id: string; allow: boolean }
  | { action: "cancel" | "pause" | "resume" | "enable" | "disable" | "new" }
);
export interface QualificationHost {
  view(): ClaudeView;
  change(body: unknown): void;
}

export type TrialAction =
  | ClaudeAction
  | { revision: string; action: "send"; sample: "analysis"; question: string }
  | { revision: string; action: "save"; key: string; workspace?: string }
  | { revision: string; action: "check"; workspace?: string }
  | { revision: string; action: "remove" };
export interface TrialBridge {
  read(): Promise<ClaudeView>;
  change(input: TrialAction): Promise<ClaudeView>;
}
