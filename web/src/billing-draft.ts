// Billing has one revision for the whole page. Each editor keeps its own text and the revision it was based on.
import { paidLabels, type BillingChange, type BillingView, type Mode, type PaidSource, type Rule } from "../../src/billing-types.ts";

type Provider = BillingView["providers"][number];
type Fields = { inherit: boolean; mode: Mode; monthly: string; task: string; percent: string; sources: PaidSource[] };
export type BillingDraft = Fields & {
  provider: string | null;
  name: string;
  revision: number;
  basis: string | null;
  accepted: boolean;
};
export type Drafts = Map<string | null, BillingDraft>;

export const dollars = (n: number) => (n / 100).toFixed(2);
export function parseAmount(text: string) {
  const [whole, decimals = ""] = text.split(".");
  return /^\d{1,10}(?:\.\d{1,2})?$/.test(text) ? Number(whole) * 100 + Number(decimals.padEnd(2, "0")) : NaN;
}

// The provider's supported operations and desktop authority can change without a policy revision. Usage readings
// are only a snapshot and don't affect who or what a consent covers.
function basis(view: BillingView, provider?: Provider) {
  const scope = (p: Provider) => [p.id, p.name, p.providerManaged, p.notes, p.strict, p.monitored];
  return JSON.stringify([view.editable, view.rule, provider ? [scope(provider), provider.override] : view.providers.filter((p) => !p.override).map(scope)]);
}

export function startDraft(view: BillingView, provider?: Provider): BillingDraft {
  const rule = provider?.override ?? view.rule;
  return {
    provider: provider?.id ?? null,
    name: provider?.name ?? "Global defaults",
    revision: view.revision,
    basis: basis(view, provider),
    accepted: false,
    inherit: !!provider && !provider.override,
    mode: rule.mode,
    monthly: dollars(rule.monthlyCents),
    task: dollars(rule.taskCents),
    percent: String(rule.stopPercent),
    sources: rule.sources,
  };
}

export function editDraft(draft: BillingDraft, fields: Partial<Fields>): BillingDraft {
  const next = { ...draft, ...fields, accepted: false };
  if (fields.mode === "subscription") return { ...next, monthly: "0.00", task: "0.00", percent: "80", sources: [] };
  return next;
}

/** Ask about the most recently edited rule first on exit. Switching editors keeps the inputs, never the consent. */
export function recordDraft(drafts: Drafts, next: BillingDraft): Drafts {
  const updated: Drafts = new Map();
  for (const [id, draft] of drafts) {
    if (id !== next.provider) updated.set(id, draft.accepted ? { ...draft, accepted: false } : draft);
  }
  updated.set(next.provider, next);
  return updated;
}

function sameRule(a: Rule, b: Rule) {
  return (
    a.mode === b.mode &&
    a.monthlyCents === b.monthlyCents &&
    a.taskCents === b.taskCents &&
    a.stopPercent === b.stopPercent &&
    a.sources.length === b.sources.length &&
    a.sources.every((source) => b.sources.includes(source))
  );
}

/** The form and the leave question share one decision and the exact request drawn on their Save buttons. */
export function assessDraft(view: BillingView, draft: BillingDraft) {
  const { provider, revision, mode, inherit } = draft;
  const target = view.providers.find((p) => p.id === provider);
  const missing = provider !== null && !target;
  const current = missing ? undefined : (target?.override ?? view.rule);
  const stale = missing || revision !== view.revision || draft.basis !== basis(view, target);
  const rule: Rule = inherit
    ? view.rule
    : mode === "provider"
      ? { mode, monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] }
      : {
          mode,
          monthlyCents: parseAmount(draft.monthly),
          taskCents: parseAmount(draft.task),
          // Strict Budget has no threshold field. An edit to Monitored cannot change a hidden value or leave a hidden error.
          stopPercent: mode === "strict" ? (current?.stopPercent ?? 80) : Number(draft.percent),
          sources: draft.sources,
        };
  const valid = inherit
    ? !!target
    : mode === "provider"
      ? !!target?.providerManaged
      : Number.isSafeInteger(rule.monthlyCents) &&
        Number.isSafeInteger(rule.taskCents) &&
        rule.taskCents <= rule.monthlyCents &&
        (mode === "strict" || /^[1-9]\d?$/.test(draft.percent));
  const changed = !current || (inherit ? !!target?.override : (!!target && !target.override) || !sameRule(rule, current) || (!valid && mode !== "provider"));
  const delegate = rule.mode === "provider";
  const consent = delegate || rule.mode === "monitored";
  const change: BillingChange | undefined =
    view.editable && changed && !stale && valid && (!consent || draft.accepted)
      ? { provider, revision, rule: inherit ? null : rule, ...(delegate ? { acceptProviderBilling: true } : consent ? { acceptOvershoot: true } : {}) }
      : undefined;
  return { target, current, stale, rule, valid, changed, consent, change };
}

/** Adopt the new revision only after the owner compares the draft and the newly effective rule. */
export function keepDraft(view: BillingView, draft: BillingDraft): BillingDraft {
  const { target, current } = assessDraft(view, draft);
  if (!current || !view.editable) return draft;
  return { ...draft, revision: view.revision, basis: basis(view, target), name: target?.name ?? draft.name, accepted: false };
}

/** Keep noncanonical text (e.g. "0.") while typing. A new revision replaces only a clean editor. When the
 * effective rule now matches an edit, the edit no longer needs saving. Never drop an absent provider's draft. */
export function refreshDrafts(previous: BillingView, next: BillingView, drafts: Drafts): Drafts {
  const kept: Drafts = new Map();
  for (const [id, draft] of drafts) {
    const { stale, changed } = assessDraft(next, draft);
    if (!stale) kept.set(id, draft);
    else if (changed && assessDraft(previous, draft).changed) kept.set(id, { ...draft, basis: null, accepted: false });
  }
  return kept;
}

export const names = { subscription: "Subscription Only", strict: "Strict Budget", monitored: "Monitored Budget", provider: "Provider Managed" };
export function describeRule(rule: Rule) {
  if (rule.mode === "subscription" || rule.mode === "provider") return names[rule.mode];
  const stop = rule.mode === "monitored" ? ` · Stop at ${rule.stopPercent}%` : "";
  const sources = rule.sources.map((s) => paidLabels[s]).join(", ") || "No paid sources";
  return `${names[rule.mode]} · $${dollars(rule.taskCents)} per task · $${dollars(rule.monthlyCents)} monthly${stop} · ${sources}`;
}
