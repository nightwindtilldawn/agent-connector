// Workbench wire contract. Billing evidence never comes from the page.
export const paidLabels = { credits: "Purchased credits", overage: "Paid overage", api: "API billing" } as const;
/** Stop early, rounding down with a minimum of one cent on a positive budget. */
export const threshold = (amount: number, pct: number) => (amount > 0 ? Math.max(1, Math.floor((amount * pct) / 100)) : 0);
// Account snapshots are display-only. Only a verified task adapter can authorize dispatch.
export const accountSignals = {
  credits: "Credits reported available",
  noCredits: "No available credits reported",
  unlimited: "Unlimited credit access reported",
  extraOn: "Extra usage enabled",
  extraOff: "Extra usage disabled",
  api: "API key sign-in",
} as const;
export type AccountSignal = keyof typeof accountSignals;
export type PaidSource = keyof typeof paidLabels;
export type Mode = "subscription" | "strict" | "monitored" | "provider";
export interface Rule {
  mode: Mode;
  monthlyCents: number;
  taskCents: number;
  stopPercent: number;
  sources: PaidSource[];
}
export interface BillingChange {
  revision: number;
  provider: string | null;
  rule: Rule | null;
  acceptOvershoot?: true;
  acceptProviderBilling?: true;
}
export interface BillingView {
  revision: number;
  editable: boolean;
  rule: Rule;
  month: string;
  providers: Array<{
    id: string;
    name: string;
    override: Rule | null;
    notes: string[];
    providerManaged: boolean;
    strict: PaidSource[];
    monitored: PaidSource[];
    charged: number;
    gateway?: {
      estimatedMicros: number;
      providerCents: number | null;
      adjustmentMicros: number;
      budgetCents: number;
      paused: boolean;
    };
    reserved: number;
    pending: number;
    blocked: boolean;
    snapshot?: { signal: AccountSignal; observedAt: number };
    usage: Array<{ name: string; usedPercent: number }>;
  }>;
}
